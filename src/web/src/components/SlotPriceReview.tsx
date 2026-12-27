import type { SlotRunEstimate } from "../lib/api";
import { slotPriceReview, type CustomSlotAction } from "../lib/episode-price-review";
import { usd } from "../lib/format";
import "./slot-price-review.css";

export function SlotPriceReview({ value, action }: { value: SlotRunEstimate; action: CustomSlotAction }) {
  const review = slotPriceReview(value, action);
  return <div className="slot-price-review">
    {review.parts.map((part) => <section key={part.name}>
      <h3>{part.name}{part.provisional ? ` · provisional ${part.worstCaseSeconds ?? 15} s maximum` : " · estimate"}</h3>
      {part.estimate.lines.map((line, index) => <div className="slot-price-row" key={index}>
        <span>{line.label}<small>{line.qty} {line.unit} × {usd(line.rate, 6)}</small></span><span className="num">{usd(line.usd, 6)}</span>
      </div>)}
      <div className="slot-price-row"><strong>Part estimate</strong><strong className="num">{usd(part.estimate.totalUsd, 6)}</strong></div>
    </section>)}
    {review.totalUsd != null && <div className="slot-price-row slot-price-total"><strong>{review.provisional ? "Maximum estimate" : "Total estimate"}</strong><strong className="num">{usd(review.totalUsd, 6)}</strong></div>}
    <p>These are estimates. Final charges are calculated from provider usage after the take finishes.</p>
  </div>;
}
