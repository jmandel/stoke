import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject, type TextareaHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { Avatar } from "./Avatar";
import { useWorkspace } from "./workspace";
import { peopleIndex, typingMention } from "./mentionHandles";

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "onChange" | "value"> & {
  value: string;
  change: (text: string) => void;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
};
export function MentionInput({ value, change, inputRef, onKeyDown, ...props }: Props) {
  const users = useWorkspace((s) => s.users);
  useEffect(() => {
    if (!useWorkspace.getState().usersLoaded) void useWorkspace.getState().ensureUsers();
  }, []);
  const people = useMemo(() => peopleIndex(users), [users]);
  const local = useRef<HTMLTextAreaElement>(null),
    input = inputRef ?? local;
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const [token, setToken] = useState<ReturnType<typeof typingMention>>();
  const [index, select] = useState(0);
  const options = useMemo(() => (token ? people.find(token.query) : []), [people, token]);
  const open = options.length > 0 && !props.disabled;
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const menu = list.current,
        field = input.current;
      if (!menu || !field) return;
      const r = field.getBoundingClientRect(),
        vv = window.visualViewport;
      const top = vv?.offsetTop ?? 0,
        bottom = top + (vv?.height ?? innerHeight);
      const above = r.top - top,
        below = bottom - r.bottom;
      const up = below < 200 && above > below;
      const width = Math.min(340, innerWidth - 16);
      Object.assign(menu.style, {
        width: width + "px",
        left: Math.max(8, Math.min(innerWidth - width - 8, r.left)) + "px",
        maxHeight: Math.max(44, Math.min(270, (up ? above : below) - 12)) + "px",
        top: (up ? r.top - 4 : r.bottom + 4) + "px",
        transform: up ? "translateY(-100%)" : "none",
      });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
    };
  }, [open, input]);
  useLayoutEffect(() => {
    if (open) list.current?.children[index]?.scrollIntoView({ block: "nearest" });
  }, [open, index, token]);
  function choose(i: number) {
    if (!token || !options[i]) return;
    const before = value.slice(0, token.start) + "@" + people.handle(options[i]) + " ";
    change(before + value.slice(token.end));
    setToken(undefined);
    requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true });
      input.current?.setSelectionRange(before.length, before.length);
    });
  }
  return (
    <>
      <textarea
        {...props}
        ref={input}
        value={value}
        aria-autocomplete="list"
        aria-controls={open ? id : undefined}
        aria-activedescendant={open ? id + index : undefined}
        onBlur={() => setToken(undefined)}
        onClick={() => setToken(undefined)}
        onChange={(e) => {
          const field = e.currentTarget;
          change(field.value);
          select(0);
          setToken(typingMention(field.value, field.selectionStart));
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (open && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
            if (["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) {
              e.preventDefault();
              e.stopPropagation();
              if (e.key === "Escape") setToken(undefined);
              else if (e.key === "Enter" || e.key === "Tab") choose(index);
              else select((index + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
              return;
            }
            if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) setToken(undefined);
          }
          onKeyDown?.(e);
        }}
      />
      {open &&
        createPortal(
          <div
            className="mention-list"
            id={id}
            ref={list}
            role="listbox"
            aria-label="Mention someone"
            onMouseDown={(e) => e.preventDefault()}
          >
            {options.map((p, i) => (
              <div key={p.id} role="option" id={id + i} aria-selected={i === index} onClick={() => choose(i)}>
                <Avatar user={p} size={26} />
                <span>
                  {p.name}
                  <small>@{people.handle(p)}</small>
                </span>
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
