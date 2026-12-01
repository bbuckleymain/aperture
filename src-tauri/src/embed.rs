//! mpv inside the Aperture window (Linux desktop).
//!
//! The same layout Stremio's desktop shell uses: libmpv draws through its render
//! API (`vo=libmpv`) onto a native GL surface, and the web view sits on top of it
//! with a transparent background, so the player controls are ordinary HTML.
//!
//! GTK side: Tauri's window holds a vbox with the web view. We wrap that vbox in
//! a `GtkOverlay` whose main child is a `GtkGLArea`. The GL area stays hidden
//! (and costs nothing) until a video plays.
//!
//! One mpv instance lives for the whole run. It is controlled over its JSON IPC
//! socket by `aperture_core::mpv::connect`, exactly like the separate mpv window,
//! so progress, Simkl, rooms and tracks work unchanged. Files are started and
//! stopped here through the C API, synchronously, so a stop for the previous
//! video can never land after the next one has started.
//!
//! libmpv is loaded at run time: without it (no `mpv-libs`) Aperture starts as
//! usual and keeps using the separate mpv window.

use gtk::glib;
use gtk::prelude::*;
use libloading::Library;
use std::cell::RefCell;
use std::ffi::{c_char, c_double, c_int, c_void, CString};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

type MpvHandlePtr = *mut c_void;
type RenderCtxPtr = *mut c_void;

#[repr(C)]
struct RenderParam {
    kind: c_int,
    data: *mut c_void,
}

#[repr(C)]
struct OpenGlInitParams {
    get_proc_address: unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_void,
    ctx: *mut c_void,
}

#[repr(C)]
struct OpenGlFbo {
    fbo: c_int,
    w: c_int,
    h: c_int,
    internal_format: c_int,
}

#[repr(C)]
struct MpvEvent {
    event_id: c_int,
    error: c_int,
    reply_userdata: u64,
    data: *mut c_void,
}

const PARAM_API_TYPE: c_int = 1;
const PARAM_OPENGL_INIT_PARAMS: c_int = 2;
const PARAM_OPENGL_FBO: c_int = 3;
const PARAM_FLIP_Y: c_int = 4;
const PARAM_X11_DISPLAY: c_int = 8;
const PARAM_WL_DISPLAY: c_int = 9;
const PARAM_BLOCK_FOR_TARGET_TIME: c_int = 12;
const EVENT_SHUTDOWN: c_int = 1;
const GL_DRAW_FRAMEBUFFER_BINDING: u32 = 0x8CA6;
const GL_COLOR_BUFFER_BIT: u32 = 0x4000;

/// The libmpv entry points we use.
struct Api {
    create: unsafe extern "C" fn() -> MpvHandlePtr,
    set_option_string: unsafe extern "C" fn(MpvHandlePtr, *const c_char, *const c_char) -> c_int,
    set_property_string: unsafe extern "C" fn(MpvHandlePtr, *const c_char, *const c_char) -> c_int,
    initialize: unsafe extern "C" fn(MpvHandlePtr) -> c_int,
    command: unsafe extern "C" fn(MpvHandlePtr, *mut *const c_char) -> c_int,
    wait_event: unsafe extern "C" fn(MpvHandlePtr, c_double) -> *mut MpvEvent,
    rc_create: unsafe extern "C" fn(*mut RenderCtxPtr, MpvHandlePtr, *mut RenderParam) -> c_int,
    rc_set_update_callback:
        unsafe extern "C" fn(RenderCtxPtr, Option<unsafe extern "C" fn(*mut c_void)>, *mut c_void),
    rc_update: unsafe extern "C" fn(RenderCtxPtr) -> u64,
    rc_render: unsafe extern "C" fn(RenderCtxPtr, *mut RenderParam) -> c_int,
    rc_free: unsafe extern "C" fn(RenderCtxPtr),
}

/// The handle is only ever used through libmpv's thread-safe client API.
struct Mpv {
    api: &'static Api,
    handle: MpvHandlePtr,
    socket: PathBuf,
}
unsafe impl Send for Mpv {}
unsafe impl Sync for Mpv {}

static MPV: OnceLock<Option<Mpv>> = OnceLock::new();
static REDRAW_QUEUED: AtomicBool = AtomicBool::new(false);

thread_local! {
    // GTK objects live on the main thread only.
    static AREA: RefCell<Option<gtk::GLArea>> = const { RefCell::new(None) };
    static RENDER: RefCell<RenderCtxPtr> = const { RefCell::new(ptr::null_mut()) };
    static GL_GET_INTEGERV: RefCell<Option<unsafe extern "C" fn(u32, *mut c_int)>> = const { RefCell::new(None) };
    static GL_CLEAR_COLOR: RefCell<Option<unsafe extern "C" fn(f32, f32, f32, f32)>> = const { RefCell::new(None) };
    static GL_CLEAR: RefCell<Option<unsafe extern "C" fn(u32)>> = const { RefCell::new(None) };
}

fn leak_lib(names: &[&str]) -> Option<&'static Library> {
    names
        .iter()
        .find_map(|n| unsafe { Library::new(*n) }.ok())
        .map(|l| &*Box::leak(Box::new(l)))
}

/// libmpv from the system, or the private copy `~/.local/share/aperture/libmpv` (no-sudo installs).
fn load_api() -> Option<&'static Api> {
    let private = std::env::var_os("HOME")
        .map(|h| Path::new(&h).join(".local/share/aperture/libmpv/libmpv.so.2"))
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let lib = leak_lib(&["libmpv.so.2", "libmpv.so", &private])?;
    macro_rules! sym {
        ($name:literal) => {
            *unsafe { lib.get(concat!($name, "\0").as_bytes()) }.ok()?
        };
    }
    Some(Box::leak(Box::new(Api {
        create: sym!("mpv_create"),
        set_option_string: sym!("mpv_set_option_string"),
        set_property_string: sym!("mpv_set_property_string"),
        initialize: sym!("mpv_initialize"),
        command: sym!("mpv_command"),
        wait_event: sym!("mpv_wait_event"),
        rc_create: sym!("mpv_render_context_create"),
        rc_set_update_callback: sym!("mpv_render_context_set_update_callback"),
        rc_update: sym!("mpv_render_context_update"),
        rc_render: sym!("mpv_render_context_render"),
        rc_free: sym!("mpv_render_context_free"),
    })))
}

fn cstr(s: &str) -> CString {
    CString::new(s.replace('\0', "")).unwrap_or_default()
}

impl Mpv {
    fn start(socket: PathBuf) -> Option<Mpv> {
        let api = load_api()?;
        // libmpv refuses to start unless numbers are formatted the C way, and GTK has just set
        // the user's locale. Only number formatting goes back to C; text stays localised.
        unsafe { libc::setlocale(libc::LC_NUMERIC, c"C".as_ptr()) };
        let handle = unsafe { (api.create)() };
        if handle.is_null() {
            return None;
        }
        let mpv = Mpv {
            api,
            handle,
            socket,
        };
        let sock = mpv.socket.to_string_lossy().into_owned();
        for (k, v) in [
            ("vo", "libmpv"),
            ("hwdec", "auto-safe"),
            ("idle", "yes"),
            ("keep-open", "no"),
            ("osc", "no"),
            ("input-default-bindings", "no"),
            ("input-vo-keyboard", "no"),
            ("terminal", "no"),
            ("save-position-on-quit", "no"),
            ("audio-fallback-to-null", "yes"),
            ("audio-client-name", "Aperture"),
            ("title", "Aperture"),
            ("input-ipc-server", sock.as_str()),
        ] {
            // Options a build doesn't have (osc without Lua, say) just fail; that's fine.
            unsafe { (api.set_option_string)(handle, cstr(k).as_ptr(), cstr(v).as_ptr()) };
        }
        let log = aperture_core::mpv::log_file().map(|p| p.to_string_lossy().into_owned());
        let mut more: Vec<(&str, &str)> = aperture_core::mpv::NETWORK_OPTIONS.to_vec();
        if let Some(l) = log.as_deref() {
            more.push(("log-file", l));
            more.push(("msg-level", aperture_core::mpv::LOG_LEVELS));
        }
        for (k, v) in more {
            unsafe { (api.set_option_string)(handle, cstr(k).as_ptr(), cstr(v).as_ptr()) };
        }
        if unsafe { (api.initialize)(handle) } < 0 {
            return None;
        }
        // Nobody else reads libmpv's own event queue (the UI listens over IPC), so drain it.
        let h = handle as usize;
        std::thread::Builder::new()
            .name("mpv-events".into())
            .spawn(move || loop {
                let ev = unsafe { (api.wait_event)(h as MpvHandlePtr, -1.0) };
                if ev.is_null() || unsafe { (*ev).event_id } == EVENT_SHUTDOWN {
                    break;
                }
            })
            .ok()?;
        Some(mpv)
    }

    fn command(&self, args: &[&str]) -> Result<(), String> {
        let owned: Vec<CString> = args.iter().map(|a| cstr(a)).collect();
        let mut ptrs: Vec<*const c_char> = owned.iter().map(|c| c.as_ptr()).collect();
        ptrs.push(ptr::null());
        let r = unsafe { (self.api.command)(self.handle, ptrs.as_mut_ptr()) };
        if r < 0 {
            Err(format!("mpv refused {} ({r})", args.first().unwrap_or(&"")))
        } else {
            Ok(())
        }
    }

    fn set(&self, name: &str, value: &str) {
        unsafe {
            (self.api.set_property_string)(self.handle, cstr(name).as_ptr(), cstr(value).as_ptr())
        };
    }
}

/// Whether in-window playback is possible: libmpv loaded and the GL area installed.
pub fn available() -> bool {
    matches!(MPV.get(), Some(Some(_))) && AREA_READY.load(Ordering::SeqCst)
}
static AREA_READY: AtomicBool = AtomicBool::new(false);

/// The IPC socket of the shared mpv, for `aperture_core::mpv::connect`.
pub fn socket() -> Option<PathBuf> {
    MPV.get()?.as_ref().map(|m| m.socket.clone())
}

pub struct FileOptions<'a> {
    pub url: &'a str,
    pub title: &'a str,
    pub start: f64,
    pub alang: &'a str,
    pub slang: &'a str,
    pub sub_mode: &'a str,
    pub subtitles: &'a [String],
}

/// Stop whatever plays, set this file's options and start it. Synchronous on purpose.
pub fn load(o: FileOptions) -> Result<(), String> {
    let mpv = MPV
        .get()
        .and_then(|m| m.as_ref())
        .ok_or("mpv isn't available inside Aperture")?;
    let _ = mpv.command(&["stop"]);
    // This mpv outlives each video, and runtime changes stick to it: start every file the way a
    // freshly started mpv would (playing, normal speed, tracks picked from the language lists).
    mpv.set("pause", "no");
    mpv.set("speed", "1");
    mpv.set("aid", "auto");
    mpv.set("force-media-title", o.title);
    mpv.set(
        "start",
        &if o.start > 1.0 {
            format!("{:.1}", o.start)
        } else {
            "none".into()
        },
    );
    mpv.set("alang", o.alang);
    mpv.set("slang", o.slang);
    match o.sub_mode {
        "off" => mpv.set("sid", "no"),
        "always" => {
            mpv.set("sid", "auto");
            mpv.set("subs-with-matching-audio", "yes");
        }
        _ => {
            mpv.set("sid", "auto");
            mpv.set("subs-with-matching-audio", "no");
        }
    }
    let _ = mpv.command(&["change-list", "sub-files", "clr", ""]);
    for s in o.subtitles {
        let _ = mpv.command(&["change-list", "sub-files", "append", s]);
    }
    mpv.command(&["loadfile", o.url, "replace"])
}

/// Stop playback and leave mpv idle (it keeps running for the next video).
pub fn stop() {
    if let Some(Some(mpv)) = MPV.get() {
        let _ = mpv.command(&["stop"]);
    }
}

/// Show or hide the video surface. Main thread only.
pub fn set_visible(on: bool) {
    AREA.with(|a| {
        if let Some(area) = a.borrow().as_ref() {
            area.set_visible(on);
            if on {
                area.queue_render();
            }
        }
    });
}

// ---------- GL ----------

static GET_PROC: OnceLock<Option<unsafe extern "C" fn(*const c_char) -> *mut c_void>> =
    OnceLock::new();

unsafe extern "C" fn get_proc_address(_ctx: *mut c_void, name: *const c_char) -> *mut c_void {
    match GET_PROC.get().copied().flatten() {
        Some(f) => f(name),
        None => ptr::null_mut(),
    }
}

fn gl_fn<T: Copy>(name: &str) -> Option<T> {
    let n = cstr(name);
    let p = unsafe { get_proc_address(ptr::null_mut(), n.as_ptr()) };
    (!p.is_null()).then(|| unsafe { std::mem::transmute_copy::<*mut c_void, T>(&p) })
}

fn display_is_wayland(display: &gtk::gdk::Display) -> bool {
    display.type_().name().contains("Wayland")
}

/// The GL loader GDK itself uses: EGL on Wayland, GLX on X11.
fn init_get_proc(wayland: bool) {
    GET_PROC.get_or_init(|| unsafe {
        if wayland {
            let lib = leak_lib(&["libEGL.so.1", "libEGL.so"])?;
            Some(*lib.get(b"eglGetProcAddress\0").ok()?)
        } else {
            let lib = leak_lib(&["libGL.so.1", "libGL.so"])?;
            Some(*lib.get(b"glXGetProcAddressARB\0").ok()?)
        }
    });
}

/// The native display handle, so mpv can use VA-API zero-copy decoding with GDK's display.
fn native_display(display: &gtk::gdk::Display, wayland: bool) -> (c_int, *mut c_void) {
    let Some(lib) = leak_lib(&["libgdk-3.so.0"]) else {
        return (0, ptr::null_mut());
    };
    let gdk_ptr = display.as_ptr() as *mut c_void;
    unsafe {
        let (kind, sym): (c_int, &[u8]) = if wayland {
            (PARAM_WL_DISPLAY, b"gdk_wayland_display_get_wl_display\0")
        } else {
            (PARAM_X11_DISPLAY, b"gdk_x11_display_get_xdisplay\0")
        };
        match lib.get::<unsafe extern "C" fn(*mut c_void) -> *mut c_void>(sym) {
            Ok(f) => (kind, f(gdk_ptr)),
            Err(_) => (0, ptr::null_mut()),
        }
    }
}

unsafe extern "C" fn on_update(_ctx: *mut c_void) {
    // Called on one of mpv's threads: only schedule a redraw on the GTK thread.
    if REDRAW_QUEUED.swap(true, Ordering::SeqCst) {
        return;
    }
    glib::idle_add_once(|| {
        REDRAW_QUEUED.store(false, Ordering::SeqCst);
        AREA.with(|a| {
            if let Some(area) = a.borrow().as_ref() {
                area.queue_render();
            }
        });
    });
}

fn create_render_context(area: &gtk::GLArea) {
    let Some(Some(mpv)) = MPV.get() else { return };
    if RENDER.with(|r| !r.borrow().is_null()) {
        return;
    }
    area.make_current();
    if let Some(e) = area.error() {
        eprintln!("aperture: GL area failed: {e}");
        return;
    }
    let display = area.display();
    let wayland = display_is_wayland(&display);
    init_get_proc(wayland);
    GL_GET_INTEGERV.with(|f| *f.borrow_mut() = gl_fn("glGetIntegerv"));
    GL_CLEAR_COLOR.with(|f| *f.borrow_mut() = gl_fn("glClearColor"));
    GL_CLEAR.with(|f| *f.borrow_mut() = gl_fn("glClear"));

    let api_type = cstr("opengl");
    let mut init = OpenGlInitParams {
        get_proc_address,
        ctx: ptr::null_mut(),
    };
    let (disp_kind, disp_ptr) = native_display(&display, wayland);
    let mut params = vec![
        RenderParam {
            kind: PARAM_API_TYPE,
            data: api_type.as_ptr() as *mut c_void,
        },
        RenderParam {
            kind: PARAM_OPENGL_INIT_PARAMS,
            data: &mut init as *mut _ as *mut c_void,
        },
    ];
    if disp_kind != 0 && !disp_ptr.is_null() {
        params.push(RenderParam {
            kind: disp_kind,
            data: disp_ptr,
        });
    }
    params.push(RenderParam {
        kind: 0,
        data: ptr::null_mut(),
    });
    let mut ctx: RenderCtxPtr = ptr::null_mut();
    let r = unsafe { (mpv.api.rc_create)(&mut ctx, mpv.handle, params.as_mut_ptr()) };
    if r < 0 || ctx.is_null() {
        eprintln!("aperture: mpv render context failed ({r})");
        return;
    }
    unsafe { (mpv.api.rc_set_update_callback)(ctx, Some(on_update), ptr::null_mut()) };
    RENDER.with(|c| *c.borrow_mut() = ctx);
}

fn free_render_context(area: &gtk::GLArea) {
    let Some(Some(mpv)) = MPV.get() else { return };
    let ctx = RENDER.with(|c| std::mem::replace(&mut *c.borrow_mut(), ptr::null_mut()));
    if !ctx.is_null() {
        area.make_current();
        unsafe { (mpv.api.rc_free)(ctx) };
    }
}

fn render(area: &gtk::GLArea) -> glib::Propagation {
    let Some(Some(mpv)) = MPV.get() else {
        return glib::Propagation::Proceed;
    };
    let ctx = RENDER.with(|c| *c.borrow());
    let scale = area.scale_factor();
    let (w, h) = (
        area.allocated_width() * scale,
        area.allocated_height() * scale,
    );
    if ctx.is_null() {
        GL_CLEAR_COLOR.with(|c| {
            GL_CLEAR.with(|cl| {
                if let (Some(c), Some(cl)) = (*c.borrow(), *cl.borrow()) {
                    unsafe {
                        c(0.0, 0.0, 0.0, 1.0);
                        cl(GL_COLOR_BUFFER_BIT);
                    }
                }
            })
        });
        return glib::Propagation::Stop;
    }
    let mut fbo: c_int = 0;
    GL_GET_INTEGERV.with(|f| {
        if let Some(f) = *f.borrow() {
            unsafe { f(GL_DRAW_FRAMEBUFFER_BINDING, &mut fbo) };
        }
    });
    let mut target = OpenGlFbo {
        fbo,
        w,
        h,
        internal_format: 0,
    };
    let mut flip: c_int = 1;
    // Never block the GTK thread waiting for a frame's display time.
    let mut block: c_int = 0;
    let mut params = [
        RenderParam {
            kind: PARAM_OPENGL_FBO,
            data: &mut target as *mut _ as *mut c_void,
        },
        RenderParam {
            kind: PARAM_FLIP_Y,
            data: &mut flip as *mut _ as *mut c_void,
        },
        RenderParam {
            kind: PARAM_BLOCK_FOR_TARGET_TIME,
            data: &mut block as *mut _ as *mut c_void,
        },
        RenderParam {
            kind: 0,
            data: ptr::null_mut(),
        },
    ];
    unsafe {
        (mpv.api.rc_update)(ctx);
        (mpv.api.rc_render)(ctx, params.as_mut_ptr());
    }
    glib::Propagation::Stop
}

/// Start the shared mpv and put the video surface under the web view. Main thread, during setup.
pub fn install(window: &gtk::ApplicationWindow, vbox: &gtk::Box, socket: PathBuf) -> bool {
    let started = MPV.get_or_init(|| Mpv::start(socket));
    if started.is_none() {
        return false;
    }
    let area = gtk::GLArea::new();
    area.set_has_alpha(false);
    area.set_auto_render(false);
    area.connect_realize(create_render_context);
    area.connect_unrealize(free_render_context);
    area.connect_render(|a, _| render(a));

    let overlay = gtk::Overlay::new();
    window.remove(vbox);
    overlay.add(&area);
    overlay.add_overlay(vbox);
    overlay.set_overlay_pass_through(vbox, false);
    window.add(&overlay);
    overlay.show();
    vbox.show();
    area.set_visible(false);
    AREA.with(|a| *a.borrow_mut() = Some(area));
    AREA_READY.store(true, Ordering::SeqCst);
    true
}
