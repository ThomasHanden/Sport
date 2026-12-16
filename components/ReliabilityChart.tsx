"use client";
/** Forecast chance against how often it happened. A point on the dashed line is a perfect forecast. */
import { useState, type CSSProperties, type ReactNode } from "react";
import { pct } from "@/lib/display";
import { commas } from "@/lib/format";
import type { Bucket } from "@/lib/models/common";
import { beside, Expander, Table } from "./ui";

const W = 480, H = 280, LEFT = 52, RIGHT = 14, TOP = 10, BOTTOM = 42, TICKS = [0, 0.25, 0.5, 0.75, 1];
const x = (p: number): number => LEFT + p * (W - LEFT - RIGHT), y = (p: number): number => H - BOTTOM - p * (H - TOP - BOTTOM);

export function ReliabilityChart({ label, rows, children }: { label: string; rows: readonly Bucket[]; children?: ReactNode }) {
  const [over, setOver] = useState<{ row: Bucket; at: CSSProperties } | null>(null), path = rows.map((r, i) => `${i ? "L" : "M"}${x(r.forecast).toFixed(1)} ${y(r.actual).toFixed(1)}`).join("");
  const show = (row: Bucket) => (e: { currentTarget: Element }) => setOver({ row, at: beside(e.currentTarget.getBoundingClientRect()) }), hide = () => setOver(null);
  return (
    <figure>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="group" aria-label={`${label}: forecast chance against how often it happened`}>
        {TICKS.map((t) => (
          <g key={t}>
            <path className="grid" d={`M${x(t)} ${y(0)}V${y(1)}M${x(0)} ${y(t)}H${x(1)}`} />
            <text x={x(t)} y={y(0) + 17} textAnchor="middle">{pct(t)}</text><text x={x(0) - 8} y={y(t) + 4} textAnchor="end">{pct(t)}</text>
          </g>
        ))}
        <text x={x(0.5)} y={H - 5} textAnchor="middle">Forecast chance</text><text transform={`translate(11 ${y(0.5)}) rotate(-90)`} textAnchor="middle">How often it happened</text>
        <path className="perfect" d={`M${x(0)} ${y(0)}L${x(1)} ${y(1)}`} /><path className="series" d={path} />
        {rows.map((r) => (
          <g key={r.bucket} className="point" tabIndex={0} role="img" aria-label={`Forecast ${r.bucket}: happened ${pct(r.actual, 1)} of the time`} onPointerEnter={show(r)} onPointerLeave={hide} onFocus={show(r)} onBlur={hide}>
            <circle className="target" cx={x(r.forecast)} cy={y(r.actual)} r={14} /><circle cx={x(r.forecast)} cy={y(r.actual)} r={5} />
          </g>
        ))}
      </svg>
      {over && <div className="tip" style={over.at}><b>{over.row.bucket}</b><br />Average forecast {pct(over.row.forecast, 1)}<br />Happened {pct(over.row.actual, 1)}<br />{commas(over.row.lines)} lines</div>}
      {children}
      <Expander title="Numbers behind the chart"><BucketTable label={label} rows={rows} /></Expander>
    </figure>
  );
}

export const BucketTable = ({ label, rows }: { label: string; rows: readonly Bucket[] }) => (
  <Table label={label} rows={rows} columns={[
    { name: "Forecast", cell: (r) => r.bucket, by: (r) => r.forecast }, { name: "Average forecast", cell: (r) => pct(r.forecast, 1), by: (r) => r.forecast, num: true },
    { name: "Happened", cell: (r) => pct(r.actual, 1), by: (r) => r.actual, num: true }, { name: "Lines", cell: (r) => commas(r.lines), by: (r) => r.lines, num: true },
  ]} />
);
