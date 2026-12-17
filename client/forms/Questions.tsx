import { type QItem, answerText, typeName } from "../../src/forms/model";
export function Questions({ items }: { items?: QItem[] }) {
  return items?.map((item) => (
    <div key={item.linkId} className="fm-read">
      {item.type === "display" ? (
        item.text
      ) : (
        <>
          <strong>{item.text || item.linkId}</strong>
          <div className="muted">
            {[typeName(item.type), item.required && "Required", item.repeats && "Multiple answers"]
              .filter(Boolean)
              .join(" · ")}
          </div>
        </>
      )}
      {!!item.answerOption?.length && (
        <details>
          <summary>Choices ({item.answerOption.length})</summary>
          <ul>
            {item.answerOption.map((option, index) => (
              <li key={index}>{answerText(option)}</li>
            ))}
          </ul>
        </details>
      )}
      {item.item && <Questions items={item.item} />}
    </div>
  ));
}
