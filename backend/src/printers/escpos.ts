/**
 * ESC/POS renderer for City Square tickets.
 *
 * The database stores tickets as JSON (see ticket.builders.ts) so the payload
 * stays inspectable. A thermal printer needs raw ESC/POS bytes, so this module
 * turns any stored ticket payload into a print image sized for the device's
 * paper: 80mm units print 48 columns, 58mm units only 32. Every rule, column
 * row and word wrap is recalculated from that count so small-paper printers
 * get a properly aligned ticket instead of clipped 80mm text.
 */

const TZ = 'Africa/Dar_es_Salaam';

export type PaperWidth = 58 | 80;

/**
 * COMPACT (default) trims optional rows and blank feeds so a ticket uses the
 * shortest possible length while keeping every price and order fact.
 * STANDARD keeps the roomy legacy spacing for sites that prefer it.
 */
export type ReceiptDensity = 'COMPACT' | 'STANDARD';

/** Printable columns for the two supported paper widths. */
export function columnsForPaper(width: PaperWidth | number | null | undefined): number {
  return Number(width) === 58 ? 32 : 48;
}

const ESC = 0x1b;
const GS = 0x1d;

class EscPos {
  private parts: Buffer[] = [];

  raw(...bytes: number[]) {
    this.parts.push(Buffer.from(bytes));
    return this;
  }

  init() {
    // Initialize, then select PC437 (safe default on 80mm units).
    return this.raw(ESC, 0x40).raw(ESC, 0x74, 0x00);
  }

  align(mode: 0 | 1 | 2) {
    return this.raw(ESC, 0x61, mode);
  }

  bold(on: boolean) {
    return this.raw(ESC, 0x45, on ? 1 : 0);
  }

  doubleSize(on: boolean) {
    return this.raw(GS, 0x21, on ? 0x11 : 0x00);
  }

  text(value: string) {
    this.parts.push(Buffer.from(sanitize(value), 'latin1'));
    return this;
  }

  line(value = '') {
    return this.text(value + '\n');
  }

  cut(feedLines = 3) {
    // Feed just enough for the cutter; compact tickets skip wasted paper.
    return this.text('\n'.repeat(Math.max(1, feedLines))).raw(GS, 0x56, 0x42, 0x00);
  }

  build(): Buffer {
    return Buffer.concat(this.parts);
  }
}

/** Keep bytes inside CP437/Latin-1 range so no printer emulation garbles them. */
function sanitize(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\u2014|\u2013/g, '-')
    .replace(/\u2018|\u2019/g, "'")
    .replace(/\u201c|\u201d/g, '"')
    .replace(/\u00a0/g, ' ');
}

function formatWhen(iso: string | null | undefined): string {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('day')}/${get('month')}/${get('year')} ${get('hour')}:${get('minute')}`;
}

function money(value: unknown, columns: number): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0.00';
  // Grouping separators waste 1-2 characters per row on 58mm paper.
  return columns <= 32
    ? n.toFixed(2)
    : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function padRow(left: string, right: string, width: number): string {
  const room = width - right.length - 1;
  const head = left.length > room ? left.slice(0, Math.max(0, room - 1)) + '~' : left;
  const gap = Math.max(1, width - head.length - right.length);
  return head + ' '.repeat(gap) + right;
}

function wrap(value: string, width: number, indent = ''): string[] {
  const words = String(value ?? '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = indent;
  for (const word of words) {
    const candidate = current.trim() === '' ? current + word : current + ' ' + word;
    if (candidate.length > width && current.trim() !== '') {
      lines.push(current);
      current = ' '.repeat(indent.length) + word;
    } else {
      current = candidate;
    }
  }
  if (current.trim() !== '') lines.push(current);
  return lines;
}

function rule(char: string, width: number): string {
  return char.repeat(width);
}

function prettyOrderType(value: unknown): string {
  return String(value ?? '').replace(/_/g, ' ');
}

/** Compact timestamp: a receipt usually needs "27/11 02:27", not the year. */
function formatShortWhen(iso: string | null | undefined): string {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('day')}/${get('month')} ${get('hour')}:${get('minute')}`;
}

function clip(value: unknown, width: number): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > width ? text.slice(0, Math.max(0, width - 1)) + '~' : text;
}

interface StoredLine {
  productName: string;
  quantity: number;
  notes?: string | null;
  unitPrice?: number;
  lineTotal?: number;
}

/**
 * Centered double-height title. Double-width glyphs halve the usable columns,
 * so long names drop back to normal width instead of overflowing 58mm paper.
 */
function titleBlock(b: EscPos, main: string, subtitle: string, columns: number) {
  b.align(1).bold(true);
  if (main.length <= Math.floor(columns / 2)) {
    b.doubleSize(true).line(main).doubleSize(false);
  } else {
    b.line(main);
  }
  if (subtitle) b.line(subtitle);
  b.bold(false);
}

/** Double-height amount centered on its own line (grand totals). */
function bigAmount(b: EscPos, label: string, amount: string, columns: number) {
  b.align(1).bold(true);
  b.line(label);
  if (amount.length <= Math.floor(columns / 2)) {
    b.doubleSize(true).line(amount).doubleSize(false);
  } else {
    b.line(amount);
  }
  b.bold(false);
}

function renderPreparation(ticket: any, columns: number): Buffer {
  const b = new EscPos().init();
  titleBlock(
    b,
    String(ticket?.header?.restaurantName ?? 'CITY SQUARE'),
    String(ticket?.header?.station ?? '') + ' ORDER',
    columns,
  );
  b.align(0).line(rule('=', columns));
  b.line(`Order : ${ticket?.header?.orderNumber ?? ''}`);
  b.line(`Table : ${ticket?.context?.table ?? '-'}`);
  b.line(`Waiter: ${ticket?.context?.waiter ?? ''}`);
  b.line(`Type  : ${prettyOrderType(ticket?.context?.orderType)}`);
  b.line(`Time  : ${formatWhen(ticket?.header?.createdAt)}`);
  b.line(rule('-', columns));

  const lines: StoredLine[] = Array.isArray(ticket?.lines) ? ticket.lines : [];
  for (const line of lines) {
    const label = `${line.quantity} x ${String(line.productName ?? '')}`;
    const labelLines = wrap(label, columns);
    b.bold(true);
    for (const row of labelLines.length ? labelLines : [label]) b.line(row);
    b.bold(false);
    for (const note of wrap(line.notes ?? '', columns, '    ')) b.line(note);
  }

  b.line(rule('-', columns));
  if (ticket?.context?.notes) {
    b.line('Order note:');
    for (const note of wrap(ticket.context.notes, columns, '  ')) b.line(note);
    b.line(rule('-', columns));
  }
  b.align(1).line(`Printed ${formatWhen(new Date().toISOString())}`);
  b.cut();
  return b.build();
}

function renderPricedLines(b: EscPos, lines: StoredLine[], columns: number) {
  for (const line of lines) {
    const amount = money(
      line.lineTotal ?? Number(line.unitPrice ?? 0) * Number(line.quantity ?? 0),
      columns,
    );
    const label = `${line.quantity} x ${String(line.productName ?? '')}`;
    // Narrow rolls wrap the product name instead of truncating it; the price
    // stays on the first row, every extra row is plain text.
    const rows = wrap(label, Math.max(8, columns - amount.length - 1));
    if (rows.length <= 1) {
      b.line(padRow(label, amount, columns));
    } else {
      rows.forEach((row, index) => {
        b.line(index === 0 ? padRow(row, amount, columns) : row);
      });
    }
    for (const note of wrap(line.notes ?? '', columns, '    ')) b.line(note);
  }
}

function renderReceipt(ticket: any, columns: number): Buffer {
  const b = new EscPos().init();
  titleBlock(
    b,
    String(ticket?.header?.restaurantName ?? 'CITY SQUARE'),
    'RECEIPT',
    columns,
  );
  b.align(0).line(rule('=', columns));
  b.line(`Order : ${ticket?.header?.orderNumber ?? ''}`);
  b.line(`Table : ${ticket?.context?.table ?? '-'}`);
  b.line(`Waiter: ${ticket?.context?.waiter ?? ''}`);
  b.line(`Type  : ${prettyOrderType(ticket?.context?.orderType)}`);
  b.line(`Time  : ${formatWhen(ticket?.header?.createdAt)}`);
  b.line(rule('-', columns));

  renderPricedLines(b, Array.isArray(ticket?.lines) ? ticket.lines : [], columns);

  b.line(rule('-', columns));
  const totals = ticket?.totals ?? {};
  b.line(padRow('Subtotal', money(totals.subtotal, columns), columns));
  if (Number(totals.discountAmount) > 0) {
    b.line(padRow('Discount', '-' + money(totals.discountAmount, columns), columns));
  }
  bigAmount(b, 'TOTAL', `${money(totals.totalAmount, columns)} ${totals.currency ?? ''}`.trim(), columns);
  b.align(0).line(rule('=', columns));
  b.align(1).line(String(ticket?.footer?.message ?? 'Thank you - Karibu tena'));
  b.line(`Printed ${formatWhen(new Date().toISOString())}`);
  b.cut();
  return b.build();
}

function renderConsolidated(ticket: any, columns: number): Buffer {
  const b = new EscPos().init();
  titleBlock(
    b,
    String(ticket?.header?.restaurantName ?? 'CITY SQUARE'),
    'CONSOLIDATED BILL',
    columns,
  );
  b.align(0).line(rule('=', columns));
  b.line(`Table : ${ticket?.header?.table ?? '-'}`);
  b.line(`Type  : ${prettyOrderType(ticket?.header?.orderType)}`);
  b.line(`Orders: ${ticket?.header?.orderCount ?? ''}`);
  b.line(rule('-', columns));

  const sections: any[] = Array.isArray(ticket?.sections) ? ticket.sections : [];
  for (const section of sections) {
    b.bold(true).line(`#${section.orderNumber ?? ''}`).bold(false);
    b.line(`Waiter: ${section.waiter ?? ''}   ${formatWhen(section.createdAt)}`);
    renderPricedLines(b, Array.isArray(section.lines) ? section.lines : [], columns);
    b.line(padRow('Order subtotal', money(section.subtotal, columns), columns));
    b.line(rule('-', columns));
  }

  const totals = ticket?.totals ?? {};
  bigAmount(b, 'GRAND TOTAL', money(totals.grandTotal, columns), columns);
  b.align(0).line(`Currency: ${totals.currency ?? ''}`);
  b.line(rule('=', columns));
  b.align(1).line(String(ticket?.footer?.message ?? 'Thank you - Karibu tena'));
  b.line(`Printed ${formatWhen(new Date().toISOString())}`);
  b.cut();
  return b.build();
}

// ---------------------------------------------------------------------------
// Compact renderers — shortest possible paper length, same information.
// ---------------------------------------------------------------------------

function renderPreparationCompact(ticket: any, columns: number): Buffer {
  const b = new EscPos().init();
  titleBlock(
    b,
    clip(ticket?.header?.restaurantName ?? 'CITY SQUARE', columns),
    `${String(ticket?.header?.station ?? '')} ORDER`.trim(),
    columns,
  );
  b.align(0).line(rule('-', columns));
  b.line(clip(`#${ticket?.header?.orderNumber ?? ''}  ${ticket?.context?.table ?? '-'}`, columns));
  b.line(clip(`${prettyOrderType(ticket?.context?.orderType)} - ${ticket?.context?.waiter ?? ''}`, columns));
  b.line(`Time: ${formatShortWhen(ticket?.header?.createdAt)}`);
  b.line(rule('-', columns));

  const lines: StoredLine[] = Array.isArray(ticket?.lines) ? ticket.lines : [];
  for (const line of lines) {
    b.bold(true);
    for (const row of wrap(`${line.quantity} x ${String(line.productName ?? '')}`, columns)) {
      b.line(row);
    }
    b.bold(false);
    for (const note of wrap(line.notes ?? '', columns, '    ')) b.line(note);
  }

  const orderNote = String(ticket?.context?.notes ?? '').trim();
  if (orderNote) {
    b.line(rule('-', columns));
    for (const note of wrap(orderNote, columns, '  ')) b.line(note);
  }

  b.cut(2);
  return b.build();
}

function renderReceiptCompact(ticket: any, columns: number): Buffer {
  const b = new EscPos().init();
  const name = clip(ticket?.header?.restaurantName ?? 'CITY SQUARE', columns);
  b.align(1).bold(true);
  if (name.length <= Math.floor(columns / 2)) {
    b.doubleSize(true).line(name).doubleSize(false);
  } else {
    b.line(name);
  }
  b.line('RECEIPT').bold(false);

  b.align(0).line(rule('-', columns));
  b.line(clip(`#${ticket?.header?.orderNumber ?? ''}  ${ticket?.context?.table ?? 'Takeaway'}`, columns));
  b.line(clip(`${prettyOrderType(ticket?.context?.orderType)} - ${ticket?.context?.waiter ?? ''}`, columns));
  b.line(`Time: ${formatShortWhen(ticket?.header?.createdAt)}`);
  b.line(rule('-', columns));

  renderPricedLines(b, Array.isArray(ticket?.lines) ? ticket.lines : [], columns);

  b.line(rule('-', columns));
  const totals = ticket?.totals ?? {};
  const currency = String(totals.currency ?? '');
  if (Number(totals.discountAmount) > 0) {
    b.line(padRow('Subtotal', money(totals.subtotal, columns), columns));
    b.line(padRow('Discount', '-' + money(totals.discountAmount, columns), columns));
  }
  b.bold(true).line(
    padRow('TOTAL', `${money(totals.totalAmount, columns)} ${currency}`.trim(), columns),
  );
  b.bold(false);
  b.align(1).line(clip(ticket?.footer?.message ?? 'Thank you - Karibu tena', columns));
  b.cut(2);
  return b.build();
}

function renderConsolidatedCompact(ticket: any, columns: number): Buffer {
  const b = new EscPos().init();
  titleBlock(
    b,
    clip(ticket?.header?.restaurantName ?? 'CITY SQUARE', columns),
    'CONSOLIDATED BILL',
    columns,
  );
  b.align(0).line(rule('-', columns));
  b.line(
    clip(
      `Table ${ticket?.header?.table ?? '-'} - ${prettyOrderType(ticket?.header?.orderType)}` +
        ` - ${ticket?.header?.orderCount ?? ''} orders`,
      columns,
    ),
  );
  b.line(rule('-', columns));

  const sections: any[] = Array.isArray(ticket?.sections) ? ticket.sections : [];
  for (const section of sections) {
    b.bold(true).line(clip(`#${section.orderNumber ?? ''}`, columns));
    b.bold(false).line(
      clip(`${section.waiter ?? ''} - ${formatShortWhen(section.createdAt)}`, columns),
    );
    renderPricedLines(b, Array.isArray(section.lines) ? section.lines : [], columns);
    b.line(padRow('Subtotal', money(section.subtotal, columns), columns));
  }

  const totals = ticket?.totals ?? {};
  b.line(rule('-', columns));
  b.bold(true).line(
    padRow(
      'GRAND TOTAL',
      `${money(totals.grandTotal, columns)} ${totals.currency ?? ''}`.trim(),
      columns,
    ),
  );
  b.bold(false);
  b.align(1).line(clip(ticket?.footer?.message ?? 'Thank you - Karibu tena', columns));
  b.cut(2);
  return b.build();
}

/** Last resort for payloads from a future format: print them as wrapped text. */
function renderPlain(payload: string, columns: number): Buffer {
  const b = new EscPos().init();
  for (const line of wrap(payload, columns)) b.line(line);
  b.cut();
  return b.build();
}

export function renderTicket(
  payload: string,
  paperWidth: PaperWidth | number = 80,
  density: ReceiptDensity = 'COMPACT',
): Buffer {
  const columns = columnsForPaper(paperWidth);
  const compact = density !== 'STANDARD';
  let ticket: any;
  try {
    ticket = JSON.parse(payload);
  } catch {
    return renderPlain(payload, columns);
  }
  if (!ticket || typeof ticket !== 'object') return renderPlain(payload, columns);
  if (ticket.kind === 'RECEIPT') {
    if (ticket.consolidated) {
      return compact
        ? renderConsolidatedCompact(ticket, columns)
        : renderConsolidated(ticket, columns);
    }
    return compact ? renderReceiptCompact(ticket, columns) : renderReceipt(ticket, columns);
  }
  if (ticket.kind === 'PREPARATION') {
    return compact ? renderPreparationCompact(ticket, columns) : renderPreparation(ticket, columns);
  }
  return renderPlain(payload, columns);
}

/** Self-check ticket used by the "Test print" button in Settings. */
export function buildTestTicketPayload(restaurantName: string, printerName: string): string {
  return JSON.stringify({
    format: 'CITY_SQUARE_TICKET_V1',
    kind: 'PREPARATION',
    station: 'TEST PRINT',
    header: {
      restaurantName,
      station: 'TEST PRINT',
      orderNumber: 'TEST',
      createdAt: new Date().toISOString(),
    },
    context: {
      waiter: 'Manager',
      table: '-',
      orderType: 'SYSTEM CHECK',
      notes: `Printer: ${printerName}`,
    },
    lines: [
      { productName: 'Thermal printer connection OK', quantity: 1, notes: null },
      { productName: 'Kitchen / bar / receipt routing active', quantity: 1, notes: null },
    ],
    footer: { generatedAt: new Date().toISOString() },
  });
}
