import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { PageSearch } from '../../components/PageSearch';
import { Busy, Loading } from '../../components/Loading';
import {
  listCategories, listProducts, listTables, getActiveOrderForTable, getOrder,
  createOrder, appendItems, uuid,
} from '../../lib/waiter.api';
import type { CategoryRow, ProductRow, FullOrder } from '../../lib/waiter.api';

export function OrderPage() {
  const { tableId: routeParam } = useParams<{ tableId: string }>();
  const navigate = useNavigate();
  const isTakeaway = routeParam === 'takeaway';
  const tableId = isTakeaway ? null : routeParam;

  // Catalog
  const [categories, setCategories] = useState<CategoryRow[]>([]);
  const [products, setProducts] = useState<ProductRow[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  // Existing order (if table is active)
  const [activeOrder, setActiveOrder] = useState<FullOrder | null>(null);
  const [tableName, setTableName] = useState<string | null>(null);

  // Cart (unsent items only)
  const [cart, setCart] = useState<Record<string, number>>({});
  const [cartOpen, setCartOpen] = useState(false);
  const [ticketOpen, setTicketOpen] = useState(true);
  const [sending, setSending] = useState(false);
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  // ---- Load catalog + existing order ----
  useEffect(() => {
    if (!tableId && !isTakeaway) return;
    let cancelled = false;

    (async () => {
      const [catsRes, prodsRes] = await Promise.all([listCategories(), listProducts()]);
      if (cancelled) return;
      if (!catsRes.ok || !prodsRes.ok) {
        setCatalogError('Failed to load catalog');
        setCatalogLoading(false);
        return;
      }
      setCategories(catsRes.data?.categories ?? []);
      setProducts(prodsRes.data?.products ?? []);
      setSelectedCategoryId(catsRes.data?.categories?.[0]?.id ?? null);
      setCatalogLoading(false);

      if (isTakeaway) return; // no existing order to resume
      const tablesRes = await listTables();
      if (!cancelled && tablesRes.ok) {
        setTableName(tablesRes.data?.tables?.find((t) => t.id === tableId)?.name ?? null);
      }
      const activeRes = await getActiveOrderForTable(tableId);
      if (cancelled) return;
      if (activeRes.ok && activeRes.data?.activeOrderId) {
        const orderRes = await getOrder(activeRes.data.activeOrderId);
        if (!cancelled && orderRes.ok && orderRes.data) {
          setActiveOrder(orderRes.data);
        }
      }
    })();

    return () => { cancelled = true; };
  }, [tableId, isTakeaway]);

  // Auto-dismiss toast
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 2500);
    return () => window.clearTimeout(t);
  }, [toast]);

  const productsForCategory = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q) {
      return products.filter((p) =>
        p.name.toLowerCase().includes(q) || (p.sku ?? '').toLowerCase().includes(q),
      );
    }
    return products.filter((p) => !selectedCategoryId || p.categoryId === selectedCategoryId);
  }, [products, selectedCategoryId, query]);

  const cartLines: Array<{ product: ProductRow; qty: number }> = useMemo(() => {
    const out: Array<{ product: ProductRow; qty: number }> = [];
    for (const [pid, qty] of Object.entries(cart)) {
      if (qty <= 0) continue;
      const p = products.find((x) => x.id === pid);
      if (p) out.push({ product: p, qty });
    }
    return out;
  }, [cart, products]);

  const cartItemCount = cartLines.reduce((s, l) => s + l.qty, 0);
  const cartTotal = cartLines.reduce(
    (s, l) => s + parseFloat(l.product.sellingPrice) * l.qty,
    0,
  );

  const sentItems = activeOrder?.items ?? [];
  const sentTotal = activeOrder ? parseFloat(activeOrder.totalAmount) : 0;
  const orderTotal = sentTotal + cartTotal;
  const currency = activeOrder?.currency ?? 'TZS';

  const tableLabel = isTakeaway ? 'Takeaway' : (activeOrder?.table?.name ?? tableName ?? 'Table');

  const setQty = (productId: string, next: number) => {
    setCart((c) => {
      const copy = { ...c };
      if (next <= 0) delete copy[productId];
      else copy[productId] = next;
      return copy;
    });
  };

  const stepLine = (product: ProductRow, next: number) => {
    const cap = product.stockManaged ? product.available ?? 0 : Infinity;
    setQty(product.id, Math.max(0, Math.min(next, cap)));
  };

  const onSend = async () => {
    if ((!tableId && !isTakeaway) || cartLines.length === 0 || sending) return;
    setSending(true);
    setToast(null);

    try {
      const payloadItems = cartLines.map((l) => ({
        productId: l.product.id,
        quantity: l.qty,
      }));

      // Takeaway: always a new order, no table. Table order: append if active, else create.
      let res;
      if (activeOrder && !isTakeaway) {
        res = await appendItems(activeOrder.id, { clientUuid: uuid(), items: payloadItems });
      } else if (isTakeaway) {
        res = await createOrder({
          clientUuid: uuid(),
          orderType: 'TAKEAWAY',
          items: payloadItems,
        });
      } else {
        res = await createOrder({
          clientUuid: uuid(),
          tableId: tableId!,
          orderType: 'DINE_IN',
          items: payloadItems,
        });
      }

      if (!res.ok || !res.data) {
        setToast({ kind: 'err', text: res.errorMessage ?? 'Send failed' });
        return;
      }
      setActiveOrder(res.data);
      setCart({});
      setCartOpen(false);
      setToast({ kind: 'ok', text: 'Sent to kitchen' });
    } catch (error) {
      setToast({
        kind: 'err',
        text: `Could not send the order: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <div className="order-header">
        <button className="back" onClick={() => navigate('/waiter')}>←</button>
        <div className="title">{isTakeaway ? 'Takeaway' : tableLabel} · Taking order</div>
        <button
          type="button"
          className="pos-ticket-toggle"
          onClick={() => setTicketOpen((v) => !v)}
          aria-pressed={ticketOpen}
          title={ticketOpen ? 'Hide live order review' : 'Show live order review'}
        >
          {ticketOpen ? 'Hide review' : 'Live review'}
        </button>
      </div>

      <div className="pos-layout">
        <aside className={`pos-ticket${ticketOpen ? ' open' : ''}`} aria-label="Live order review">
          <div className="pos-ticket-inner">
            <div className="pos-ticket-head">
              <div className="pos-ticket-titles">
                <span className="pos-ticket-title">Live order review</span>
                <span className="pos-ticket-table">{tableLabel}</span>
              </div>
              <div className="pos-ticket-badges">
                <span className="pos-ticket-live"><i aria-hidden="true" />Live</span>
                <span className="pos-ticket-count">{cartItemCount} new</span>
              </div>
            </div>
            <div className="pos-ticket-lines">
              {sentItems.length > 0 && (
                <>
                  <div className="pos-ticket-section">Sent to kitchen</div>
                  {sentItems.map((it) => (
                    <div className="pos-ticket-line sent" key={it.id}>
                      <span className="qty">{it.quantity}×</span>
                      <span className="name">{it.productName}</span>
                      <span className="amount">
                        {currency} {Math.round(parseFloat(it.lineTotal)).toLocaleString()}
                      </span>
                    </div>
                  ))}
                </>
              )}
              {cartLines.length > 0 ? (
                <>
                  <div className="pos-ticket-section">New items</div>
                  {cartLines.map((l) => {
                    const cap = l.product.stockManaged ? l.product.available ?? 0 : Infinity;
                    return (
                      <div className="pos-ticket-line" key={l.product.id}>
                        <span className="ticket-stepper">
                          <button
                            type="button"
                            aria-label={`Decrease ${l.product.name}`}
                            onClick={() => stepLine(l.product, l.qty - 1)}
                          >
                            −
                          </button>
                          <span className="qty">{l.qty}×</span>
                          <button
                            type="button"
                            aria-label={`Increase ${l.product.name}`}
                            onClick={() => stepLine(l.product, l.qty + 1)}
                            disabled={l.qty >= cap}
                          >
                            +
                          </button>
                        </span>
                        <span className="name">{l.product.name}</span>
                        <span className="amount">
                          {currency} {Math.round(parseFloat(l.product.sellingPrice) * l.qty).toLocaleString()}
                        </span>
                      </div>
                    );
                  })}
                </>
              ) : (
                <p className="pos-ticket-empty">
                  {sentItems.length > 0
                    ? 'Add more items to extend this order.'
                    : 'Tap + on a product and it appears here instantly.'}
                </p>
              )}
            </div>
            <div className="pos-ticket-foot">
              {sentTotal > 0 && (
                <div className="pos-ticket-sent">
                  <span>Already sent</span>
                  <span>{currency} {Math.round(sentTotal).toLocaleString()}</span>
                </div>
              )}
              <div className="pos-ticket-total">
                <span>{sentTotal > 0 ? 'Order total' : 'New items'}</span>
                <strong>{currency} {Math.round(orderTotal).toLocaleString()}</strong>
              </div>
              <button
                className="pos-ticket-send"
                disabled={cartItemCount === 0 || sending}
                onClick={onSend}
              >
                {sending ? <Busy label="Sending…" /> : 'Send to kitchen'}
              </button>
            </div>
          </div>
        </aside>

        <div className="page pos-main" style={{ paddingTop: 0 }}>
        {catalogError && <div className="error">{catalogError}</div>}

        {sentItems.length > 0 && (
          <div className="sent-section">
            <h3>Already sent to kitchen</h3>
            {sentItems.map((it) => (
              <div className="sent-item" key={it.id}>
                <span>
                  <span className="qty">{it.quantity}×</span>
                  {it.productName}
                </span>
              </div>
            ))}
          </div>
        )}

        {sentItems.length === 0 && activeOrder === null && (
          <p className="muted" style={{ marginTop: 16 }}>New order — add items below.</p>
        )}

        <div className="category-tabs">
          {categories.map((c) => (
            <button
              key={c.id}
              className={`category-tab${c.id === selectedCategoryId ? ' active' : ''}`}
              onClick={() => setSelectedCategoryId(c.id)}
            >
              {c.name}
            </button>
          ))}
        </div>

        <PageSearch
          value={query}
          onChange={setQuery}
          placeholder="Search the menu by product name or SKU…"
          count={query.trim() ? `${productsForCategory.length} found` : undefined}
        />

        {catalogLoading && <Loading label="Loading the menu…" />}

        {query.trim() && productsForCategory.length === 0 && (
          <p className="muted">No menu items match your search.</p>
        )}

        <div className="product-list">
          {productsForCategory.map((p) => {
            const qty = cart[p.id] ?? 0;
            const available = p.available ?? 0;
            const isManaged = p.stockManaged === true;
            const outOfStock = isManaged && available <= 0;
            const limitReached = isManaged && qty >= available;
            const canIncrement = !outOfStock && !limitReached;
            return (
              <div className="product-card" key={p.id}>
                <div className="info">
                  <span className="name">{p.name}</span>
                  <span className="price">TZS {parseInt(p.sellingPrice, 10).toLocaleString()}</span>
                </div>
                <div className="qty-controls">
                  <button
                    aria-label={`Decrease ${p.name}`}
                    onClick={() => setQty(p.id, qty - 1)}
                    disabled={qty === 0}
                  >−</button>
                  <span className="qty">{qty}</span>
                  <button
                    aria-label={`Increase ${p.name}`}
                    onClick={() => setQty(p.id, qty + 1)}
                    disabled={!canIncrement}
                  >+</button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      </div>

      <div
        className={`cart-bar pos-cart-bar${cartItemCount === 0 ? ' empty' : ''}`}
        onClick={() => { if (cartItemCount > 0) setCartOpen(true); }}
      >
        <div className="summary">
          <span className="items-count">
            {cartItemCount === 0 ? 'Cart is empty' : `${cartItemCount} item${cartItemCount === 1 ? '' : 's'}`}
          </span>
          <span className="total">
            TZS {Math.round(cartTotal).toLocaleString()}
          </span>
        </div>
        <button
          className="send"
          disabled={cartItemCount === 0 || sending}
          onClick={(e) => { e.stopPropagation(); if (cartItemCount > 0) { setCartOpen(true); } }}
        >
          {sending ? <Busy label="Sending…" /> : 'Review'}
        </button>
      </div>

      {cartOpen && (
        <div className="cart-sheet-backdrop" onClick={() => setCartOpen(false)}>
          <div className="cart-sheet" onClick={(e) => e.stopPropagation()}>
            <h3>Review — {tableLabel}</h3>
            {cartLines.map((l) => (
              <div className="cart-sheet-item" key={l.product.id}>
                <span>{l.qty}× {l.product.name}</span>
                <span>TZS {Math.round(parseFloat(l.product.sellingPrice) * l.qty).toLocaleString()}</span>
              </div>
            ))}
            <button
              className="send"
              style={{
                width: '100%', marginTop: 16, padding: 14, borderRadius: 8,
                border: 0, background: 'var(--primary)', color: '#fff',
                fontWeight: 600, fontSize: '1rem',
              }}
              disabled={sending}
              onClick={onSend}
            >
              {sending ? <Busy label="Sending…" /> : 'Send to kitchen'}
            </button>
            <button className="close-btn" onClick={() => setCartOpen(false)}>Close</button>
          </div>
        </div>
      )}

      {toast && <div className={`toast${toast.kind === 'err' ? ' error' : ''}`}>{toast.text}</div>}
    </>
  );
}
