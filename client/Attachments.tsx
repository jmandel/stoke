import { downloadBinary } from "./scopedMedia";
import React, { useEffect, useRef, useState } from "react";
import { Download, File, Paperclip, Plus, RefreshCw, X } from "lucide-react";
import { MAX_IMAGE_BYTES, binaryUrl } from "../src/binary/model";
import { onNotice, watchObject } from "../src/live/client";
import { all, write } from "./api";
import { identify, notify, useWorkspace } from "./workspace";
import { Avatar } from "./Avatar";
import { peekSpaceHomeAttachments } from "./spaceHome";

interface FileRecord {
  id: string;
  title: string;
  version?: string;
  url: string;
  size: number;
  added?: string;
  author?: string;
}

/** Attachments download the original bytes. Inline images use the separate
 * paste / image editor with format checks and re-encoding. */
const asBase64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(reader.error || Error("Could not read this file."));
    reader.readAsDataURL(file);
  });

const fileName = (name: string) =>
  name
    .replace(/[\u0000-\u001f\u007f\/\\\u202a-\u202e\u2066-\u2069]+/g, " ")
    .trim()
    .slice(0, 200) || "attachment";
const sizeLabel = (size: number) =>
  size < 1024 ? size + " B" : size < 1048576 ? Math.ceil(size / 1024) + " KB" : (size / 1048576).toFixed(1) + " MB";

async function attach(file: File, subject: string, who: string) {
  if (!file.size) throw Error("This file is empty.");
  if (file.size > MAX_IMAGE_BYTES) throw Error("Choose a file of 5 MB or less.");
  const data = await asBase64(file);
  const checkAccount = () => {
    if (useWorkspace.getState().me !== who) throw Error("Account changed. Select the file again.");
  };
  checkAccount();
  const binary = await write("POST", "Binary", {
    resourceType: "Binary",
    contentType: "application/octet-stream",
    securityContext: { reference: subject },
    data,
  });
  if (!binary?.id) throw Error("No file id returned.");
  checkAccount();
  const contentType = /^[a-z0-9.+-]+\/[a-z0-9.+_-]+$/i.test(file.type) ? file.type : "application/octet-stream";
  const attachment = { title: fileName(file.name), url: binaryUrl(binary.id), contentType, size: file.size };
  // A failed link leaves unreferenced bytes. The normal orphan sweep handles
  // them, including the case where the response was lost after a successful POST.
  await write("POST", "DocumentReference", {
    resourceType: "DocumentReference",
    status: "current",
    date: new Date().toISOString(),
    author: [{ reference: "Practitioner/" + who }],
    context: { related: [{ reference: subject }] },
    content: [{ attachment }],
  });
}

function record(doc: any, subject: string): FileRecord[] {
  const a = doc.content?.[0]?.attachment;
  if (
    doc.status !== "current" ||
    !doc.context?.related?.some((r: any) => r.reference === subject) ||
    !/^\/fhir\/Binary\/[a-zA-Z0-9.-]{1,64}$/.test(a?.url || "")
  )
    return [];
  return [
    {
      id: doc.id,
      version: doc.meta?.versionId,
      title: fileName(a.title || "attachment"),
      url: a.url,
      size: a.size || 0,
      added: doc.date,
      author: doc.author?.[0]?.reference?.split("/")[1],
    },
  ];
}

type AttachmentProps = {subject:string; readOnly?:boolean; insert?: (title:string,url:string)=>void};
export function Attachments({ subject, insert, readOnly }: AttachmentProps) {
  const me = useWorkspace((s) => s.me);
  if (!/^(?:Task|Composition)\/[a-zA-Z0-9.-]{1,64}$/.test(subject)) return null;
  return <Files key={subject + ":" + me} subject={subject} insert={insert} readOnly={readOnly} />;
}

function Files({ subject, insert, readOnly }: AttachmentProps) {
  const me = useWorkspace((s) => s.me);
  const chooser = useRef<HTMLInputElement>(null);
  const [bootDocs] = useState(() => peekSpaceHomeAttachments(subject));
  const [files, show] = useState<FileRecord[]>(() =>
    bootDocs
      ? bootDocs.flatMap((doc) => record(doc, subject)).sort((a, b) => (b.added || "").localeCompare(a.added || ""))
      : [],
  );
  const bootSkipRef = useRef(Boolean(bootDocs));
  const [pending, uploading] = useState("");
  const [problem, fail] = useState("");
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const detach = readOnly ? undefined : watchObject(subject);
    const off = onNotice((n) => {
      if (
        n.slot === "gap" ||
        (n.focus.some((ref) => ref.startsWith("DocumentReference/")) &&
          n.refs.some((ref) => ref === subject || ref.startsWith(subject + "/")))
      )
        refresh((n) => n + 1);
    });
    return () => {
      off();
      detach?.();
    };
  }, [subject,readOnly]);
  useEffect(() => {
    if (bootSkipRef.current && revision === 0) {
      bootSkipRef.current = false;
      return;
    }
    const ctrl = new AbortController();
    all("DocumentReference?related=" + encodeURIComponent(subject) + "&status=current&_count=100", ctrl.signal).then(
      (docs) => {
        if (ctrl.signal.aborted) return;
        fail("");
        show(docs.flatMap((doc) => record(doc, subject)).sort((a, b) => (b.added || "").localeCompare(a.added || "")));
      },
      (e) => {
        if (!ctrl.signal.aborted) fail(e.message);
      },
    );
    return () => ctrl.abort();
  }, [revision, subject]);

  const remove = async (f: FileRecord) => {
    if (readOnly || !me || f.author !== me || !confirm("Remove “" + f.title + "” from this item?")) return;
    try {
      await write(
        "DELETE",
        "DocumentReference/" + f.id,
        undefined,
        f.version ? { "If-Match": 'W/"' + f.version + '"' } : {},
      );
      refresh((n) => n + 1);
      notify("Removed " + f.title);
    } catch (e) {
      notify((e as Error).message, "error");
    }
  };
  const add = async (file?: File) => {
    if (readOnly || !file || pending) return;
    const user = await identify();
    if (!user) return;
    uploading(file.name);
    try {
      await attach(file, subject, user);
      refresh((n) => n + 1);
      notify("Attached " + fileName(file.name));
    } catch (e) {
      notify((e as Error).message, "error");
    } finally {
      uploading("");
    }
  };

  if (readOnly && !files.length && !problem) return null;
  return (
    <section
      className="shared-files"
      aria-label="Attachments"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        if (e.dataTransfer.files.length > 1) notify("Attach one file at a time.", "error");
        else void add(e.dataTransfer.files[0]);
      }}
    >
      <div className="flex">
        <Paperclip size={15} />
        <strong>Attachments</strong>
        {files.length > 0 && <small>{files.length}</small>}
        {!readOnly && <>
        <input
          hidden
          type="file"
          ref={chooser}
          aria-label="Choose attachment"
          onChange={(e) => {
            void add(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
        <button
          type="button"
          className="button quiet small"
          disabled={!!pending}
          title="One file up to 5 MB"
          onClick={async () => {
            if (await identify()) chooser.current?.click();
          }}
        >
          {pending ? (
            <>
              <span className="spinner" />
              Uploading…
            </>
          ) : (
            <>
              <Plus size={14} />
              Attach file
            </>
          )}
        </button>
        </>}
      </div>
      {problem && (
        <button type="button" className="button quiet small" title={problem} onClick={() => refresh((n) => n + 1)}>
          <RefreshCw size={14} />
          Retry loading attachments
        </button>
      )}
      {files.map((f) => (
        <div className="shared-file" key={f.id}>
          <a title={"Download " + f.title} href={f.url} download={f.title} onClick={e=>downloadBinary(e,e.currentTarget)}>
            <File size={16} />
            <span>{f.title}</span>
            <small>{sizeLabel(f.size)}</small>
            <Avatar id={f.author} size={20} />
            <Download size={15} />
          </a>
          {insert && <button type="button" className="button small" disabled={!!pending}
            onClick={() => insert(f.title, f.url)}>Insert link</button>}
          {!readOnly && !insert && me && me === f.author && (
            <button
              type="button"
              className="icon-button"
              title="Remove attachment"
              aria-label={"Remove " + f.title}
              onClick={() => remove(f)}
            >
              <X size={14} />
            </button>
          )}
        </div>
      ))}
    </section>
  );
}
