import { useState, useRef, useEffect } from "react";
import { answerText, type QRItem, type QuestionnaireResponse } from "../../src/forms/model";
import { type reviewDocument } from "./reviewDocument";

function text(items: QRItem[]): string {
  return items
    .map((i) =>
      [
        ...(i.answer ?? []).map((a) => [answerText(a), text(a.item ?? [])].filter(Boolean).join(" ")),
        text(i.item ?? []),
      ]
        .filter(Boolean)
        .join(" · "),
    )
    .join("\n");
}
export function DocumentReview({
  review,
  apply,
}: {
  review: ReturnType<typeof reviewDocument>;
  apply: (qr: QuestionnaireResponse) => void;
}) {
  const [choices, choose] = useState(new Map<string, "mine" | "theirs">());
  const section = useRef<HTMLElement>(null);
  useEffect(() => section.current?.focus(), []);
  return (
    <section ref={section} tabIndex={-1} className="fm-notice">
      <strong>Someone saved changes while you were editing.</strong>
      <p>Separate changes will be combined. Review your answers before saving again.</p>
      {review.conflicts.map((c) => (
        <fieldset className="fc-group" key={c.id}>
          <legend>{c.title}</legend>
          {(["mine", "theirs"] as const).map((side) => (
            <label key={side}>
              <input
                type="radio"
                name={"choice-" + c.id}
                checked={choices.get(c.id) === side}
                onChange={() => choose(new Map(choices).set(c.id, side))}
              />
              {side === "mine" ? "Keep my answer" : "Use latest answer"} · {text(c[side]) || "Blank"}
            </label>
          ))}
        </fieldset>
      ))}
      <button
        type="button"
        className="button"
        disabled={choices.size !== review.conflicts.length}
        onClick={() => apply(review.merged(choices))}
      >
        Review combined changes
      </button>
    </section>
  );
}
