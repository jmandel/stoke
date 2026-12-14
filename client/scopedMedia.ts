import { useEffect, useRef } from "react";
import { actingAsId, workspaceFetch } from "../src/fhir";
import { isImageType } from "../src/binary/model";
import { scopedWorkspace } from "./api";
import { notify } from "./workspace";

// Native <img> and download navigations cannot carry the demo identity.
// Scope this exception to local Binary reads in the mixed rehearsal.
export const binaryPath = /^\/fhir\/Binary\/(?!\.{1,2}$)[a-zA-Z0-9.-]{1,64}$/;
async function load(path: string, signal?: AbortSignal) {
  if (!binaryPath.test(path)) throw Error("Invalid file link");
  const user = actingAsId();
  const result = await workspaceFetch(path, {
    method: "GET",
    signal,
    cache: "no-store",
    redirect: "error",
    headers: user ? { "x-stoke-acting-as": user } : {},
  });
  if (!result.ok) throw Error("File unavailable");
  const blob = await result.blob();
  if (user !== actingAsId()) throw Error("Account changed");
  return blob;
}

export function downloadBinary(e: React.MouseEvent, link: HTMLAnchorElement) {
  const path = link.getAttribute("href") || "";
  if (!scopedWorkspace || !binaryPath.test(path)) return;
  e.preventDefault();
  const name = link.download || link.textContent?.trim() || "attachment";
  void load(path)
    .then((blob) => {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    })
    .catch(() => notify("File unavailable", "error"));
}

export function useInlineFiles(html: string) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!scopedWorkspace || !ref.current || !html.includes("data-stoke-file"))
      return;
    const controller = new AbortController();
    const urls: string[] = [];
    for (const img of ref.current.querySelectorAll<HTMLImageElement>(
      "img[data-stoke-file]"
    )) {
      const path = img.dataset.stokeFile!;
      void load(path, controller.signal)
        .then((blob) => {
          if (controller.signal.aborted || !img.isConnected) return;
          if (!isImageType(blob.type)) throw Error("Unsupported image");
          img.src = URL.createObjectURL(blob);
          urls.push(img.src);
        })
        .catch(() => {
          if (!controller.signal.aborted) img.title = "Image unavailable";
        });
    }
    return () => {
      controller.abort();
      urls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [html]);
  return ref;
}
