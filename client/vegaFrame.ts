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
    const { spec, dark } = e.data;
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
    await view.runAsync();
    resize();
    send({ done: true, warnings: warnings.slice(0, 3) });
  } catch (err) {
    send({ error: (err as Error).message });
  }
});
send({ ready: true });
