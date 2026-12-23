import { formatClock, formatDuration } from "../../../../../frontend/src/core/format";

export const clock = (ms: number): string => formatClock(0, ms);
export const nm1 = (nm: number): string => `${nm < 99.95 ? nm.toFixed(1) : nm.toFixed(0)} nm`;
export const duration = formatDuration;
