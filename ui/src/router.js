import { useEffect, useState } from "preact/hooks";

function parse(hash) {
  const raw = hash.replace(/^#/, "") || "/home";
  const [pathPart, queryPart = ""] = raw.split("?");
  const segs = pathPart.split("/").filter(Boolean).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
  return { segs, query: new URLSearchParams(queryPart), raw };
}

export function useRoute() {
  const [route, setRoute] = useState(() => parse(location.hash));
  useEffect(() => {
    const f = () => setRoute(parse(location.hash));
    window.addEventListener("hashchange", f);
    return () => window.removeEventListener("hashchange", f);
  }, []);
  return route;
}

export const enc = encodeURIComponent;
export const href = (...parts) => "#/" + parts.map((p) => enc(p)).join("/");
export const detailHref = (type, id, query = "") => `#/detail/${enc(type)}/${enc(id)}${query ? "?" + query : ""}`;
export function go(hash) {
  if (location.hash === hash) window.dispatchEvent(new Event("hashchange"));
  else location.hash = hash;
}
export const back = () => (history.length > 1 ? history.back() : go("#/home"));
