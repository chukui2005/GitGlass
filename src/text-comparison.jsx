import { useI18n } from "./i18n.js";
import "./text-comparison.css";

function TextSide({ label, text, side }) {
  const { t } = useI18n();
  return (
    <div className="restore-side" data-side={side}>
      <span>{label}</span>
      {text ? (
        <pre dir="ltr">{text}{!text.endsWith("\n") && <small>{t("末尾没有换行")}</small>}</pre>
      ) : <em>{t("无内容")}</em>}
    </div>
  );
}

export function TextComparison({ before, after, left, right, highlighted = true }) {
  return (
    <div className="restore-columns" data-highlighted={highlighted}>
      {left && <TextSide side="before" label={left} text={before} />}
      {right && <TextSide side="after" label={right} text={after} />}
    </div>
  );
}
