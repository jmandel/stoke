import React, { useLayoutEffect, useRef, useState } from "react";
import { colorOf, type CoSession } from "../../src/wiki/coedit";

type Peer = { id: number; name: string; color: string; head: number };

// The title is a single Y.Map string. Unlike the body, its caret is a UTF-16
// offset in the current value, not a relative position in a Y.Text.
export function TitleEditor({ session, title, enter }: { session: CoSession; title: string; enter: () => void }) {
  const { awareness } = session;
  const input = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const [peers, setPeers] = useState<Peer[]>([]);
  useLayoutEffect(() => {
    let previous = "";
    function refresh() {
      const next: Peer[] = [];
      for (const [id, state] of awareness.getStates()) {
        if (id === awareness.clientID || state.cursor || !Number.isSafeInteger(state.titleHead) || state.titleHead < 0) continue;
        if (typeof state.user?.who !== "string" || typeof state.user.name !== "string") continue;
        next.push({ id, name: state.user.name, color: colorOf(state.user.who), head: state.titleHead });
      }
      const key = JSON.stringify(next);
      if (key !== previous) setPeers(next);
      previous = key;
    }
    refresh();
    awareness.on("change", refresh);
    return () => awareness.off("change", refresh);
  }, [awareness]);

  const selection = useRef<{
    value: string;
    start: number;
    end: number;
    direction: HTMLTextAreaElement["selectionDirection"];
  } | null>(null);
  function publish() {
    const el = input.current;
    const state = awareness.getLocalState();
    if (!el || document.activeElement !== el || !state) return;
    const { value, selectionStart: start, selectionEnd: end, selectionDirection: direction } = el;
    selection.current = { value, start, end, direction };
    const head = direction === "backward" ? start : end;
    if (state.cursor || state.titleHead !== head) awareness.setLocalState({ ...state, cursor: null, titleHead: head });
  }

  // Assigning a remote value to a textarea moves the native selection to
  // the end. Preserve positions outside the changed span and announce the
  // new offset, even when the local editor hasn't moved since the edit.
  useLayoutEffect(() => {
    const field = input.current;
    const saved = selection.current;
    if (!field || document.activeElement !== field) return;
    if (saved && saved.value !== title) {
      const before = saved.value;
      let start = 0, end = before.length;
      const delta = title.length - end;
      while (start < end && before[start] === title[start]) start++;
      while (end > start && end + delta > start && before[end - 1] === title[end + delta - 1]) end--;
      const move = (i: number) => i <= start ? i : Math.max(i, end) + delta;
      field.setSelectionRange(move(saved.start), move(saved.end), saved.direction);
    }
    publish();
  }, [title, awareness]);

  // Measure the intact string so that inserting a marker cannot alter wrapping.
  useLayoutEffect(() => {
    const field = input.current!, copy = mirror.current;
    if (!copy) return;
    function position() {
      if (!copy) return;
      copy.style.width = field.clientWidth + "px";
      const box = copy.getBoundingClientRect();
      const range = document.createRange();
      peers.forEach(({ head }, i) => {
        range.setStart(copy.firstChild!, Math.min(head, title.length));
        range.collapse(true);
        const rect = range.getBoundingClientRect();
        const caret = copy.children[i] as HTMLElement;
        const y = rect.top - box.top - field.scrollTop;
        caret.hidden = y + rect.height / 2 < 0 || y + rect.height / 2 > field.clientHeight;
        caret.style.left = rect.left - box.left - field.scrollLeft + "px";
        caret.style.top = y + "px";
        caret.style.height = Math.min(rect.height, field.clientHeight - y) + "px";
        // Put labels outside the textarea so wrapped lines stay readable.
        caret.style.setProperty("--below-title", field.clientHeight - y + "px");
        caret.classList.toggle("wrapped", y > rect.height / 2);
        caret.classList.toggle("near-end", box.right - rect.left < 150);
      });
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(field);
    observer.observe(copy);
    field.addEventListener("scroll", position);
    return () => { observer.disconnect(); field.removeEventListener("scroll", position); };
  }, [peers, title]);

  return <div className="folio-title-wrap">
    <textarea ref={input} rows={1} className="folio-title" placeholder="Page title" aria-label="Page title"
      value={title} onFocus={publish} onSelect={publish} onKeyUp={publish} onClick={publish}
      onKeyDown={e => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); enter(); }
      }}
      onChange={e => { session.setTitle(e.target.value.replace(/[\r\n]+/g, " ")); publish(); }} />
    {!!peers.length && <div ref={mirror} className="folio-title-copy" aria-hidden="true">{title || "\u200b"}{peers.map(peer =>
      <span className="folio-title-peer" key={peer.id} style={{ color: peer.color }}>
        <span style={{ background: peer.color }}>{peer.name}</span>
      </span>)}</div>}
  </div>;
}
