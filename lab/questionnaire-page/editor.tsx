import { useLayoutEffect, useRef } from "react";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { defaultKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage, markdownKeymap } from "@codemirror/lang-markdown";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import { Bold, Italic, Code, List, ListOrdered, Quote, Heading2, Undo2, Redo2 } from "lucide-react";
import { visualProjection } from "../../src/wiki/visual";
import { lineStyle, toggleInline } from "../../src/wiki/format";
import { keepScrollOnRemoteChanges } from "../../src/wiki/keepScroll";
import { session as s } from "./session";
import type { Field } from "./model";
let current: EditorView | undefined;
const commands = [
  ["Undo", Undo2, "undo", "z"],
  ["Redo", Redo2, "undo", "y"],
  ["Heading", Heading2, "block", "## "],
  ["Bold", Bold, "inline", "**"],
  ["Italic", Italic, "inline", "*"],
  ["Inline code", Code, "inline", "`"],
  ["Bulleted list", List, "block", "- "],
  ["Numbered list", ListOrdered, "block", "1. "],
  ["Quote", Quote, "block", "> "],
] as const;
export function Tools({ enabled }: { enabled: boolean }) {
  return (
    <div className="tools" role="toolbar" aria-label="Format passage">
      {commands.map(([name, Icon, type, mark]) => (
        <button
          key={name}
          title={name}
          aria-label={name}
          disabled={!enabled}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            const v = current;
            if (!v) return;
            v.focus();
            if (type === "undo") yUndoManagerKeymap[mark === "z" ? 0 : 1].run?.(v);
            else v.dispatch((type === "block" ? lineStyle : toggleInline)(v.state, mark));
          }}
        >
          <Icon size={17} />
        </button>
      ))}
    </div>
  );
}
export function TextField({ field }: { field: Field }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const key = field.linkId,
      t = s.doc.getText(key),
      rich = field.type === "text";
    let view: EditorView;
    view = new EditorView({
      parent: host.current!,
      doc: t.toString(),
      extensions: [
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ "aria-label": field.text, role: "textbox", spellcheck: "true" }),
        placeholder(rich ? "Start writing…" : "Untitled guide"),
        EditorView.domEventHandlers({
          focus() {
            current = rich ? view : undefined;
            s.focus(key);
          },
        }),
        rich
          ? [markdown({ base: markdownLanguage }), visualProjection(() => {}), keepScrollOnRemoteChanges(() => view)]
          : [],
        keymap.of([
          ...yUndoManagerKeymap,
          ...(rich
            ? [
                {
                  key: "Mod-b",
                  run: (v: EditorView) => {
                    v.dispatch(toggleInline(v.state, "**"));
                    return true;
                  },
                },
                {
                  key: "Mod-i",
                  run: (v: EditorView) => {
                    v.dispatch(toggleInline(v.state, "*"));
                    return true;
                  },
                },
                ...markdownKeymap,
              ]
            : [
                {
                  key: "Enter",
                  run: () => {
                    document.getElementById("sponsor")?.focus();
                    return true;
                  },
                },
              ]),
          ...defaultKeymap,
        ]),
        yCollab(t, s.awareness),
      ],
    });
    return () => view.destroy();
  }, [field]);
  return <div className={"passage " + (field.type === "string" ? "title" : "")} ref={host} data-field={field.linkId} />;
}
