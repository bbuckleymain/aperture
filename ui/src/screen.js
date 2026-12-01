// The screen belongs to the player while it is open. On Android that means immersive full screen
// and no display timeout: without the wake flag the system dims and then sleeps the screen after
// its usual timeout, part-way through a film.
//
// Both players use this (the built-in <video> one and the one mpv draws on). It is entered once per
// player mount, so starting the next episode does not dip out of full screen on the way.
import { useEffect } from "preact/hooks";
import * as bridge from "./bridge.js";

export function useAndroidPlayerScreen(onEnter) {
  useEffect(() => {
    if (!bridge.isAndroid) return;
    let dead = false;
    bridge.sys.keepAwake(true);
    bridge.sys
      .fullscreen(true)
      .then(() => !dead && onEnter?.())
      .catch(() => {});
    return () => {
      dead = true;
      bridge.sys.keepAwake(false);
      bridge.sys.fullscreen(false).catch(() => {});
    };
    // Entering is tied to the player, not the title: a next episode must stay full screen.
  }, []);
}
