const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Total-USD pill on the primary card: "$79.80" with green "$" and green cents, no sub-line. */
export function balancePillHtml(totalUsd: number, tooltip: string): string {
  const total = Math.max(0, totalUsd);
  const [whole, cents] = total >= 1000
    ? [Math.round(total).toLocaleString('en-US'), '']
    : total.toFixed(2).split('.');
  const centsHtml = cents ? `<span class="ski-detail-multi-bal-cents">.${cents}</span>` : '';
  return `<div class="ski-detail-multi-bal-pill" title="${escAttr(tooltip)}"><span class="ski-detail-multi-bal-val"><span class="ski-detail-multi-bal-usd">$</span>${whole}${centsHtml}</span></div>`;
}
