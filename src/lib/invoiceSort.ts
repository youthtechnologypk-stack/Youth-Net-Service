export type BillingSortField =
  | 'invoice_no'
  | 'subscriber'
  | 'agent'
  | 'due_date'
  | 'amount'
  | 'status';

export type SortDirection = 'asc' | 'desc';

const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

export function naturalCompare(a: string, b: string): number {
  return naturalCollator.compare(a, b);
}

export function getStatusSortRank(status: string, isOverdue: boolean): number {
  const normalized = String(status || '').trim().toUpperCase();
  if (normalized === 'PAID') return 3;
  if (isOverdue || normalized === 'OVERDUE') return 0;
  if (normalized === 'UNPAID' || normalized === 'DUE') return 1;
  if (normalized === 'PARTIAL') return 2;
  return 4;
}

export interface SortableInvoiceProjection {
  invoiceNo: string;
  subscriber: string;
  agent: string;
  dueDate: string | null | undefined;
  amount: number;
  status: string;
  isOverdue: boolean;
}

export function sortBillingItems<T>(
  items: readonly T[],
  field: BillingSortField | null,
  direction: SortDirection,
  project: (item: T) => SortableInvoiceProjection
): T[] {
  if (!field || items.length <= 1) {
    return [...items];
  }

  const multiplier = direction === 'asc' ? 1 : -1;

  return [...items].sort((itemA, itemB) => {
    const a = project(itemA);
    const b = project(itemB);
    let cmp = 0;

    switch (field) {
      case 'invoice_no': {
        cmp = naturalCompare(a.invoiceNo.trim(), b.invoiceNo.trim()) * multiplier;
        break;
      }
      case 'subscriber': {
        const subA = a.subscriber.trim();
        const subB = b.subscriber.trim();
        if (!subA && !subB) cmp = 0;
        else if (!subA) return 1;
        else if (!subB) return -1;
        else cmp = naturalCompare(subA, subB) * multiplier;
        break;
      }
      case 'agent': {
        const agentA = a.agent.trim();
        const agentB = b.agent.trim();
        if (!agentA && !agentB) cmp = 0;
        else if (!agentA) return 1; // keep empty/unassigned agents cleanly at the bottom
        else if (!agentB) return -1;
        else cmp = naturalCompare(agentA, agentB) * multiplier;
        break;
      }
      case 'due_date': {
        const timeA = a.dueDate ? new Date(a.dueDate).getTime() : NaN;
        const timeB = b.dueDate ? new Date(b.dueDate).getTime() : NaN;
        const validA = Number.isFinite(timeA);
        const validB = Number.isFinite(timeB);
        if (!validA && !validB) cmp = 0;
        else if (!validA) return 1;
        else if (!validB) return -1;
        else cmp = (timeA - timeB) * multiplier;
        break;
      }
      case 'amount': {
        const numA = Number.isFinite(Number(a.amount)) ? Number(a.amount) : 0;
        const numB = Number.isFinite(Number(b.amount)) ? Number(b.amount) : 0;
        cmp = (numA - numB) * multiplier;
        break;
      }
      case 'status': {
        const rankA = getStatusSortRank(a.status, a.isOverdue);
        const rankB = getStatusSortRank(b.status, b.isOverdue);
        if (rankA !== rankB) {
          cmp = (rankA - rankB) * multiplier;
        } else {
          cmp = naturalCompare(a.status, b.status) * multiplier;
        }
        break;
      }
    }

    if (cmp !== 0) return cmp;
    // Deterministic secondary tiebreaker by natural invoice number
    return naturalCompare(a.invoiceNo.trim(), b.invoiceNo.trim());
  });
}
