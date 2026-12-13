// Runs in a sandboxed, opaque origin. Data enters by structured clone.
import * as vega from "vega";
import { compile } from "vega-lite";
import { expressionInterpreter } from "vega-interpreter";
const plot = document.getElementById("plot")!;
const tip = document.getElementById("tip")!;
let view: vega.View | undefined;
const send = (message: object) => parent.postMessage(message, "*");
const resize = () => send({ height: Math.ceil(plot.getBoundingClientRect().height) + 12 });
new ResizeObserver(resize).observe(plot);
addEventListener("message", async (e) => {
  if (e.source !== parent || parent === window) return;
  try {
    if (e.data?.export === "png" && view) {
      send({ png: await view.toImageURL("png", 2) });
      return;
    }
    if (!e.data?.spec) return;
    const { spec, dark, id } = e.data;
    // Only declared, data-valued parameters enter the compiler. Never merge
    // arbitrary URL objects into a spec or restore expression references.
    const args = new Map<string, string>(e.data.params || []);
    const fields = (v: any) => typeof v === "string" || typeof v === "boolean" || Number.isFinite(v);
    const bindings = new Map<string, (signal: any) => unknown>();
    for (const node of [spec, ...(spec.vconcat || []), ...(spec.hconcat || []), ...(spec.layer || [])]) {
      for (const param of node.params || []) {
        const name = param.name;
        if (!/^\w+$/.test(name)) continue;
        let saved: any;
        try {
          saved = JSON.parse(args.get("p." + name) || "null");
        } catch {}
        const select = param.select?.type || param.select;
        if (select === "point" && Array.isArray(param.select.fields)) {
          const keys: string[] = param.select.fields;
          const raw = args.get("p." + name);
          if (keys.length === 1 && raw && /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(raw)) saved = [{ [keys[0]]: raw }];
          if (Array.isArray(saved) && saved.length && saved.every((row) => keys.every((k) => fields(row?.[k])))) {
            param.value = saved.map((row) => Object.fromEntries(keys.map((k) => [k, row[k]])));
          }
          bindings.set(name, (v) => v?.vlPoint?.or ?? null);
        } else if (select === "interval") {
          const channels = ["x", "y"].filter(
            (k) => node.encoding?.[k]?.field && (!param.select.encodings || param.select.encodings.includes(k))
          );
          if (!channels.length) continue;
          if (
            channels.every((k) => Array.isArray(saved?.[k]) && saved[k].length === 2 && saved[k].every(Number.isFinite))
          )
            param.value = Object.fromEntries(channels.map((k) => [k, saved[k]]));
          bindings.set(name, (v) =>
            channels.every((k) => v?.[node.encoding[k].field]?.length === 2)
              ? Object.fromEntries(channels.map((k) => [k, v[node.encoding[k].field]]))
              : null
          );
        } else if (param.bind && !select && !param.expr) {
          if (fields(saved)) param.value = saved;
          bindings.set(name, (v) => (fields(v) ? v : null));
        }
      }
    }
    const ink = dark ? "#d7dfef" : "#36405c",
      line = dark ? "#3b4659" : "#dee3ec";
    document.body.style.color = ink;
    document.body.style.background = dark ? "#171c29" : "white";
    // Vega-Lite fits unit charts automatically. Concatenated charts share
    // space with their axes, and need an explicit plot width.
    if (spec.vconcat)
      for (const child of spec.vconcat) {
        if (child.width === "container")
          child.width = Math.max(100, plot.clientWidth - ((child.encoding?.y?.axis?.labelLimit || 55) + 55));
      }
    const config = {
      background: dark ? "#171c29" : "#ffffff",
      font: "system-ui",
      axis: {
        labelColor: ink,
        titleColor: ink,
        domain: false,
        gridColor: line,
        tickColor: line,
        labelPadding: 6,
        titlePadding: 10,
      },
      legend: { labelColor: ink, titleColor: ink },
      title: { color: ink, anchor: "start" as const },
      view: { stroke: null },
      header: { labelColor: ink, titleColor: ink },
    };
    const warnings: string[] = [];
    const logger = vega.logger(vega.Warn);
    logger.warn = (...args: any[]) => {
      warnings.push(args.join(" "));
      return logger;
    };
    const compiled = compile(spec, { config, logger }).spec;
    const loader = vega.loader();
    loader.load = async () => {
      throw Error("Use the local dataset or inline values.");
    };
    loader.sanitize = async () => {
      throw Error("External resources disabled.");
    };
    const runtime = vega.parse(compiled, undefined, { ast: true });
    view?.finalize();
    plot.replaceChildren();
    tip.hidden = true;
    view = new vega.View(runtime, { renderer: "svg", expr: expressionInterpreter, loader, logger })
      .initialize(plot)
      .hover()
      .tooltip((_handler, event, _item, value) => {
        if (value == null) {
          tip.hidden = true;
          return;
        }
        tip.textContent =
          typeof value === "object"
            ? Object.entries(value)
                .map(([k, v]) => k + "  " + v)
                .join("\n")
            : String(value);
        tip.hidden = false;
        tip.style.left =
          Math.max(0, Math.min(innerWidth - tip.offsetWidth - 4, (event as MouseEvent).clientX + 12)) + "px";
        tip.style.top =
          Math.max(0, Math.min(innerHeight - tip.offsetHeight - 4, (event as MouseEvent).clientY + 12)) + "px";
      });
    const rendered = view;
    await rendered.runAsync();
    if (rendered !== view) return;
    for (const [name, extract] of bindings) {
      let timer: number;
      rendered.addSignalListener(name, (_, value) => {
        clearTimeout(timer);
        timer = window.setTimeout(() => {
          if (rendered === view) send({ id, param: name, value: extract(value) });
        }, 80);
      });
    }
    document.querySelectorAll("form,.vega-bindings").forEach(el=>plot.prepend(el));
    resize();
    send({ id, done: true, warnings: warnings.slice(0, 3) });
  } catch (err) {
    send({ id:e.data.id,error: (err as Error).message });
  }
});
send({ ready: true });
