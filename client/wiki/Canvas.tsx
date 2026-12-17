import { TitleEditor } from "./TitleEditor";
import { isProposalSource } from "../../src/wiki/igProposal";
import { ProposalGuide } from "./Proposal";
import React, { useLayoutEffect, useRef } from "react";
import { EditorView, placeholder } from "@codemirror/view";
import { UndoManager } from "yjs";
import { yCollab } from "y-codemirror.next";
import { writingStart } from "../../src/wiki/visual";
import { usePageTools, type EditorMode } from "./PageTools";
import { keepScrollOnRemoteChanges } from "../../src/wiki/keepScroll";
import type { CoSession } from "../../src/wiki/coedit";
import { syntaxTree } from "@codemirror/language";
export const Canvas = React.memo(function Canvas({
  session: s,
  title,
  mode,
}: {
  session: CoSession;
  title: string;
  mode: EditorMode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const { editor, toolbar, overlays, extensions, surfaceEvents, apply, activate } = usePageTools(s, mode);
  useLayoutEffect(() => {
    const manager = new UndoManager(s.text);
    const doc = s.text.toString();
    const v = new EditorView({
      parent: host.current!,
      doc,
      selection: { anchor: writingStart(doc) },
      extensions: [
        extensions(manager),
        EditorView.contentAttributes.of({ "aria-label": "Page content", "aria-multiline": "true" }),
        placeholder("Start writing or type / to insert a block"),
        yCollab(s.text, s.awareness, { undoManager: manager }),
        keepScrollOnRemoteChanges(() => editor.current),
      ],
    });
    activate(v);
    return () => {
      editor.current = null;
      v.destroy();
      manager.destroy();
    };
  }, [s.text]);
  return (
    <div className="folio-desk" hidden={mode === "Preview"}>
      {toolbar}
      <TitleEditor session={s} title={title} enter={() => editor.current?.focus()} />
      {isProposalSource(s.page.fromTemplate) && (
        <ProposalGuide
          session={s}
          jump={(heading, restore) =>
            apply((v) => {
              const doc = v.state.doc;
              const normalize = (title: string) => title.trim().replace(/:$/, "").toLowerCase();
              let anchor: number | undefined;
              syntaxTree(v.state).iterate({
                enter(node) {
                  if (node.name !== "ATXHeading2") return;
                  const name = v.state.sliceDoc(node.from, node.to).replace(/^## +/, "");
                  if (normalize(name) === normalize(heading)) anchor = node.to;
                },
              });
              if (anchor === undefined) {
                if (!restore) return;
                const insert = "\n\n## " + heading + "\n\n";
                v.dispatch({
                  changes: { from: doc.length, insert },
                  selection: { anchor: doc.length + insert.length },
                  scrollIntoView: true,
                });
              } else {
                const next = doc.lineAt(anchor).number + 1;
                if (next <= doc.lines && !doc.line(next).text.trim()) {
                  anchor = doc.line(next).from;
                  v.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: "center" }) });
                } else v.dispatch({ selection: { anchor }, scrollIntoView: true });
              }
            })
          }
        />
      )}
      <div ref={host} data-mode={mode} className="folio-canvas" {...surfaceEvents} />
      {overlays}
    </div>
  );
});
