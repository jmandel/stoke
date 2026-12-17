import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { CheckSquare, Square, X, ChevronDown } from "lucide-react";
import type { Space } from "../../src/model";
import { SpaceMark } from "../SpaceMark";
import {
  chooseSpace,
  deletion,
  type Edit,
  enterScope,
  imeDeletion,
  matchingSpaces,
  removeScope,
  scopeCode,
  scopeTokens,
  toggleSpace,
} from "./scope";

interface Props {
  inputRef: React.RefObject<HTMLInputElement | null>;
  defaultValue: string;
  firstFocusValue?: string;
  spaces: Space[];
  current?: string;
  frequent?: string[];
  onQuery: (raw: string) => void;
  onKeyDown: React.KeyboardEventHandler<HTMLInputElement>;
  onPicking: (open: boolean) => void;
  onFocus: () => void;
  activeId?: string;
  expanded: boolean;
}

// One adapter for native undo. setRangeText alone bypasses the browser's
// undo stack. Keep the rest of the component independent of the edit API.
function replace(input: HTMLInputElement, { start, end, text }: Edit) {
  input.focus({ preventScroll: true });
  input.setSelectionRange(start, end);
  if (!document.execCommand?.(text ? "insertText" : "delete", false, text)) {
    input.setRangeText(text, start, end, "end");
  }
}

const keepFocus: React.MouseEventHandler = (e) => e.preventDefault();

export function ScopeInput({
  inputRef,
  defaultValue,
  firstFocusValue,
  spaces,
  current,
  frequent,
  onQuery,
  onKeyDown,
  onPicking,
  onFocus,
  activeId,
  expanded,
}: Props) {
  // The native input owns typing, selection, IME, clipboard and history.
  // React renders a transparent mirror underneath it to highlight the scope.
  const [raw, setRaw] = useState(defaultValue);
  const mirror = useRef<HTMLSpanElement>(null);
  const editing = useRef(false);
  const opened = useRef(false);
  const previous = useRef<string | undefined>(undefined);
  const [mode, setMode] = useState<"all" | "complete" | "closed">("closed");
  const [index, setIndex] = useState(0);
  const [token, extra] = useMemo(() => scopeTokens(raw, spaces), [raw, spaces]);
  const space = token?.valid && !extra;

  const [position, setPosition] = useState(0);
  const field =
    token?.values.find((v) => v.start <= position && v.end >= position) ??
    token?.values.find((v) => !v.space) ??
    token?.values.at(-1);
  const [inside, setInside] = useState(false);
  function syncSelection() {
    const field = inputRef.current;
    // Reveal the original characters when navigating or selecting within a
    // qualifier. The input owns character offsets, selection and clipboard.
    setInside(!!field && !!token && field.selectionStart! <= token.end && field.selectionEnd! >= token.start);
  }
  useLayoutEffect(syncSelection, [token, expanded, mode]);
  const picking = expanded && !extra && (mode === "all" || (!!token && mode === "complete"));
  const term = mode === "all" ? "" : (field?.value ?? "");
  const preferred = previous.current;
  const options = useMemo(() => {
    if (!picking) return [];
    const matches = matchingSpaces(term, spaces, current, frequent).filter(
      (s) => mode === "all" || s === field?.space || !token?.selected.includes(s),
    );
    const first = matches.findIndex((s) => s.key === preferred);
    if (first > 0) matches.unshift(...matches.splice(first, 1));
    return matches;
  }, [picking, term, spaces, current, frequent, preferred, mode, token, field]);
  const selected = options[index] ? index : 0;
  const optionId = options.length ? "scope-option-" + selected : undefined;

  useLayoutEffect(() => {
    if (!expanded) setMode(token && !space ? "complete" : "closed");
  }, [expanded, token, space]);
  useLayoutEffect(() => {
    onPicking(picking);
  }, [picking, onPicking]);
  useLayoutEffect(() => {
    if (optionId) document.getElementById(optionId)?.scrollIntoView({ block: "nearest" });
  }, [optionId, term]);
  // Collapse a completed leading qualifier into the masthead selector. Keep
  // it in the native input for clipboard, IME and undo. Arrow into it to edit.
  const collapsed =
    expanded &&
    space &&
    token.start === 0 &&
    (!inside || mode === "all") &&
    mode !== "complete" &&
    raw[token.end] === " ";
  function align() {
    if (mirror.current && inputRef.current)
      mirror.current.style.transform = "translateX(" + -inputRef.current.scrollLeft + "px)";
  }
  useLayoutEffect(() => {
    const input = inputRef.current!;
    const prefix = mirror.current;
    input.style.textIndent = collapsed && prefix ? -prefix.getBoundingClientRect().width + "px" : "";
    align();
  }, [raw, collapsed, expanded]);

  function update(value: string, suggest: boolean) {
    const [next] = scopeTokens(value, spaces);
    const caret = inputRef.current?.selectionStart ?? value.length;
    setPosition(caret);
    const completing = next && (!next.valid || (suggest && caret === next.end));
    if (!completing) previous.current = undefined;
    setMode(completing ? "complete" : "closed");
    setIndex(0);
    setRaw(value);
    onQuery(value);
  }
  function focus(input: HTMLInputElement) {
    // Read the active space when opening. A wiki page can resolve its parent
    // after mounting. This is the initial value, outside the user's undo stack.
    if (!opened.current && !input.value && firstFocusValue) {
      input.value = firstFocusValue;
      input.setSelectionRange(input.value.length, input.value.length);
      update(input.value, false);
    }
    opened.current = true;
    onFocus();
  }
  function apply(edit: Edit, suggest = false) {
    const input = inputRef.current!;
    editing.current = true;
    try {
      replace(input, edit);
    } finally {
      editing.current = false;
    }
    update(input.value, suggest);
  }
  function erase(backward: boolean) {
    const input = inputRef.current!;
    if (!token) return false;
    const edit = deletion(raw, token, input.selectionStart!, input.selectionEnd!, backward);
    if (!edit) return false;
    previous.current = (backward ? token.values.at(-1) : token.values[0])?.space?.key;
    apply(edit);
    return true;
  }
  // React's synthetic beforeinput omits some native input types on mobile.
  useLayoutEffect(() => {
    const input = inputRef.current!;
    function before(e: InputEvent) {
      if (editing.current || !e.cancelable || e.isComposing) return;
      if (
        /^deleteContent(Backward|Forward)$/.test(e.inputType) &&
        erase(e.inputType === "deleteContentBackward")
      ) {
        e.preventDefault();
      } else if (
        !inside &&
        picking &&
        mode === "all" &&
        e.inputType === "insertText" &&
        e.data &&
        e.data.length === 1
      ) {
        // A manually opened picker accepts type-ahead without a second field.
        e.preventDefault();
        if (e.data === " " && options[selected]) changeMembership(options[selected]);
        else {
          const prefix = token?.selected.map(scopeCode).join(",") || "";
          apply(enterScope(raw, token, (prefix ? prefix + "," : "") + e.data), true);
        }
      }
    }
    input.addEventListener("beforeinput", before);
    return () => input.removeEventListener("beforeinput", before);
  });
  function changed(input: HTMLInputElement, event: InputEvent) {
    if (editing.current) return;
    const next = input.value;
    // Typing or pasting a qualifier in a scoped space replaces the implicit
    // prefix. Never broaden a query with two user-authored scopes.
    if (
      collapsed &&
      firstFocusValue &&
      raw.startsWith(firstFocusValue) &&
      next.startsWith(firstFocusValue) &&
      /(?:^|\s)spaces?:/i.test(next.slice(firstFocusValue.length)) &&
      event.inputType?.startsWith("insert")
    ) {
      const caret = input.selectionStart! - firstFocusValue.length;
      queueMicrotask(() => {
        if (input === inputRef.current && input.value === next && input === document.activeElement) {
          const text = next.slice(firstFocusValue.length);
          apply({ start: 0, end: next.length, text }, true);
          input.setSelectionRange(caret, caret);
          update(text, true);
        }
      });
      return;
    }
    if (
      token &&
      (event.isComposing ||
        event.inputType === "insertCompositionText" ||
        event.inputType?.startsWith("deleteContent"))
    ) {
      const edit = imeDeletion(raw, next, token, input.selectionStart!);
      if (edit) {
        previous.current = (field ?? token.values.at(-1))?.space?.key;
        queueMicrotask(() => {
          if (input === inputRef.current && input.value === next && input === document.activeElement)
            apply(edit);
        });
        return;
      }
    }
    update(next, event.inputType === "insertText" || event.inputType === "insertCompositionText");
  }
  function clearSpace() {
    const input = inputRef.current!;
    const edit = removeScope(raw, token);
    // Keep the caret at the same point in the remaining search text.
    const caret = input.selectionStart ?? raw.length;
    const next = caret < edit.start ? caret : Math.max(edit.start, caret - (edit.end - edit.start));
    apply(edit);
    input.setSelectionRange(next, next);
  }
  function selectSpace(s: Space) {
    const edit = chooseSpace(raw, token, s, position);
    if (!raw) edit.text += " ";
    apply(edit);
    // Replacing a prefix must leave the caret ready to type after its space.
    const field = inputRef.current!;
    const end = edit.start + edit.text.length;
    if (token?.start === 0 && field.value[end] === " ") field.setSelectionRange(end + 1, end + 1);
  }
  function changeMembership(s: Space) {
    const preferredKey = previous.current;
    apply(
      !token && raw ? { start: 0, end: 0, text: "space:" + scopeCode(s) + " " } : toggleSpace(raw, token, s),
    );
    previous.current = preferredKey;
    setIndex(options.indexOf(s));
    setMode("all");
  }
  function finish() {
    setMode("closed");
    previous.current = undefined;
    const input = inputRef.current!;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  }
  function toggle() {
    inputRef.current?.focus({ preventScroll: true });
    previous.current = token?.selected[0]?.key;
    setMode(mode === "all" ? "closed" : "all");
    setIndex(0);
  }
  function keyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey && e.code === "Space") {
      e.preventDefault();
      toggle();
      return;
    }
    if (e.key === "Escape" && picking) {
      e.preventDefault();
      e.stopPropagation();
      setMode("closed");
      return;
    }
    if (!(e.ctrlKey || e.altKey || e.shiftKey || e.metaKey)) {
      if ((e.key === "Backspace" || e.key === "Delete") && erase(e.key === "Backspace")) {
        e.preventDefault();
        return;
      }
      if (picking && options.length) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          setIndex((selected + options.length + (e.key === "ArrowDown" ? 1 : -1)) % options.length);
          return;
        }
        if (mode === "all" && e.key === " ") {
          e.preventDefault();
          changeMembership(options[selected]);
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          if (mode === "all") finish();
          else selectSpace(options[selected]);
          return;
        }
      }
    }
    onKeyDown(e);
  }

  const primary = space ? token.selected[0] : undefined;
  const label = primary ? token.selected.map((s) => s.name).join(", ") : "all spaces";

  return (
    <>
      {expanded && (
        <div className="scope-pill" onMouseDown={keepFocus}>
          <button
            type="button"
            className="facet-space"
            onClick={toggle}
            aria-label={"Search in " + label}
            title={"Search in " + label + " (Ctrl + Space)"}
            aria-haspopup="listbox"
            aria-expanded={picking}
            aria-controls={picking ? "scope-suggestions" : undefined}
          >
            {primary && <SpaceMark code={primary.key} />}
            <span>{primary ? primary.name : "All spaces"}</span>
            {primary && token.selected.length > 1 && <strong>+{token.selected.length - 1}</strong>}
            <ChevronDown size={14} />
          </button>
          {primary && (
            <button
              className="broaden"
              type="button"
              aria-label="Search all spaces"
              title="Search all spaces"
              onClick={clearSpace}
            >
              <X size={14} />
            </button>
          )}
        </div>
      )}
      <div className="scope-field">
        <div className="scope-text">
          <input
            id="global-find"
            type="text"
            ref={inputRef}
            defaultValue={defaultValue}
            role="combobox"
            aria-label={expanded ? "Find in Stoke" : "Search Stoke"}
            aria-expanded={expanded}
            aria-controls={picking ? "scope-suggestions" : "matches"}
            aria-autocomplete="list"
            aria-activedescendant={picking ? optionId : activeId}
            placeholder="Search…"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            enterKeyHint="search"
            spellCheck={false}
            aria-keyshortcuts="Control+k Meta+k Control+Space"
            onMouseDown={(e) => {
              if (!expanded && e.button === 0) {
                e.preventDefault();
                e.currentTarget.focus({ preventScroll: true });
                e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length);
              }
            }}
            onFocus={(e) => focus(e.currentTarget)}
            onSelect={syncSelection}
            onKeyDown={keyDown}
            onScroll={align}
            onInput={(e) => changed(e.currentTarget, e.nativeEvent as InputEvent)}
          />
          {space && !extra && (
            <span
              ref={mirror}
              className="scope-mirror"
              aria-hidden="true"
              style={{ visibility: collapsed ? "hidden" : "visible" }}
            >
              {raw.slice(0, token.start)}
              <b>{raw.slice(token.start, token.end)}</b>
              {collapsed ? " " : null}
            </span>
          )}
          {collapsed && token.end + 1 === raw.length && <span className="scope-hint">Search…</span>}
        </div>
        {expanded && !!raw && (!space || raw.trim() !== raw.slice(token.start, token.end)) && (
          <button
            type="button"
            aria-label="Clear query"
            onMouseDown={keepFocus}
            onClick={() =>
              apply({ start: 0, end: raw.length, text: space ? raw.slice(token.start, token.end) + " " : "" })
            }
          >
            <X size={17} />
          </button>
        )}
      </div>
      {picking && (
        <div className="facet-picker">
          {mode === "all" && (
            <div className="scope-choices" onMouseDown={keepFocus}>
              <button
                type="button"
                aria-pressed={!token}
                onClick={() => {
                  if (token) clearSpace();
                  finish();
                }}
              >
                All spaces
              </button>
              <button type="button" onClick={finish}>
                Done
              </button>
            </div>
          )}
          <div
            className="scope-options"
            id="scope-suggestions"
            role="listbox"
            aria-label="Spaces"
            aria-multiselectable={mode === "all"}
            onMouseDown={keepFocus}
          >
            {options.map((s, i) => {
              const checked = token?.selected.includes(s) ?? false;
              const Mark = checked ? CheckSquare : Square;
              return (
                <button
                  type="button"
                  tabIndex={-1}
                  role="option"
                  aria-selected={mode === "all" ? checked : selected === i}
                  data-active={selected === i}
                  key={s.id}
                  id={"scope-option-" + i}
                  onClick={() => (mode === "all" ? changeMembership(s) : selectSpace(s))}
                >
                  {mode === "all" && <Mark size={16} />}
                  <SpaceMark code={s.key} />
                  <span>{s.name}</span>
                  <code>{scopeCode(s)}</code>
                </button>
              );
            })}
            {!options.length && <p role="status">No matching space</p>}
          </div>
        </div>
      )}
    </>
  );
}
