import React, { useId, useMemo, useState } from 'react';
import { chatFollowUp, money, splitChatBlocks, splitInlineMarks } from '../lib/chatDisplay.js';
import {
  optionLabelOf,
  quoteBlockReason,
  safeHref,
  variantsShownNote,
  quoteItemFor,
  statusTagOf,
  stockLine,
  tierTagOf,
  tileFigures,
  variantLine,
} from '../lib/priceTile.js';
import { orgNamesMatch } from '../lib/quoteCrmLink.js';

function Inline({ text }) {
  return splitInlineMarks(text).map((part, i) => (
    part.bold
      ? <strong key={i} style={{ fontWeight: 600 }}>{part.t}</strong>
      : <span key={i}>{part.t}</span>
  ));
}

export function ChatProse({ text, color }) {
  const blocks = splitChatBlocks(text);
  if (!blocks.length) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {blocks.map((block, i) => {
        if (block.type === 'ul') {
          return (
            <ul key={i} style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4 }}>
              {block.items.map((item, j) => (
                <li key={j} style={{ fontFamily: "'Lexend',sans-serif", fontSize: 13, lineHeight: 1.55, color, overflowWrap: 'anywhere' }}>
                  <Inline text={item} />
                </li>
              ))}
            </ul>
          );
        }
        return (
          <div key={i} style={{ fontFamily: "'Lexend',sans-serif", fontSize: 13, lineHeight: 1.55, color, overflowWrap: 'anywhere' }}>
            <Inline text={block.text} />
          </div>
        );
      })}
    </div>
  );
}

function Stat({ B, label, value, hint, tone }) {
  const valueColor = tone === 'good' ? B.green : tone === 'warn' ? B.yellow : B.black;
  return (
    <div style={{ background: B.white, border: `1px solid ${B.border}`, borderRadius: 7, padding: '10px 12px', minWidth: 0 }}>
      <div style={{ fontFamily: "'Lexend Zetta',sans-serif", fontSize: 8, letterSpacing: 1.1, color: B.textMid, fontWeight: 700 }}>{label}</div>
      <div style={{ fontFamily: "'Russo One',sans-serif", fontSize: 20, color: valueColor, marginTop: 4, letterSpacing: 0.2 }}>{value}</div>
      {hint ? <div style={{ fontFamily: "'Lexend',sans-serif", fontSize: 11, color: B.muted, marginTop: 3 }}>{hint}</div> : null}
    </div>
  );
}

function Field({ B, label, value, onChange, placeholder, required, type = 'text', list, autoComplete }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
      <span style={{ fontFamily: "'Lexend Zetta',sans-serif", fontSize: 8, letterSpacing: 1, color: B.muted, fontWeight: 700 }}>
        {label}{required ? ' *' : ''}
      </span>
      <input
        type={type}
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        required={required}
        list={list}
        autoComplete={autoComplete || 'off'}
        style={{
          fontFamily: "'Lexend',sans-serif",
          fontSize: 12,
          border: `1px solid ${B.border}`,
          borderRadius: 5,
          padding: '7px 9px',
          color: B.text,
          background: B.white,
          width: '100%',
          boxSizing: 'border-box',
        }}
      />
    </label>
  );
}

export function ZohoQuoteForm({ B, defaults = {}, contacts = [], showQty = true, submitting, onSubmit, onCancel }) {
  const [school, setSchool] = useState(defaults.school || '');
  const [contact, setContact] = useState(defaults.contact || '');
  const [email, setEmail] = useState(defaults.email || '');
  const [city, setCity] = useState(defaults.city || '');
  const [state, setState] = useState(defaults.state || '');
  const [qty, setQty] = useState(String(defaults.qty || 1));
  const [notes, setNotes] = useState(defaults.notes || '');
  const [err, setErr] = useState('');
  const formId = useId();
  const schoolListId = `${formId}-schools`;
  const peopleListId = `${formId}-people`;

  const schools = useMemo(() => {
    const seen = new Set();
    return (contacts || []).reduce((acc, c) => {
      const name = (c.school || '').trim();
      if (!name) return acc;
      const key = name.toLowerCase();
      if (seen.has(key)) return acc;
      seen.add(key);
      acc.push(name);
      return acc;
    }, []).slice(0, 80);
  }, [contacts]);

  const people = useMemo(() => (contacts || []).filter(c => c.fullName || c.email).slice(0, 80), [contacts]);

  const fillFromContact = (name) => {
    setContact(name);
    const hit = people.find(c => (c.fullName || `${c.firstName || ''} ${c.lastName || ''}`.trim()) === name);
    if (!hit) return;
    if (hit.email && !email) setEmail(hit.email);
    if (hit.school && !school) setSchool(hit.school);
    if (hit.city && !city) setCity(hit.city);
    if (hit.state && !state) setState(hit.state);
  };

  const fillFromSchool = (name) => {
    setSchool(name);
    const q = name.trim();
    if (q.length < 4) return;
    const hits = people.filter(c => orgNamesMatch(c.school, q));
    const unique = [...new Set(hits.map(c => c.school).filter(Boolean))];
    if (unique.length !== 1) return;
    const hit = hits[0];
    if (hit.fullName && !contact) setContact(hit.fullName);
    if (hit.email && !email) setEmail(hit.email);
    if (hit.city && !city) setCity(hit.city);
    if (hit.state && !state) setState(hit.state);
  };

  const submit = (e) => {
    e?.preventDefault?.();
    const schoolName = school.trim();
    if (!schoolName) {
      setErr('School or account name is required.');
      return;
    }
    const qtyNum = Number(qty);
    onSubmit({
      school: schoolName,
      contact: contact.trim(),
      email: email.trim(),
      city: city.trim(),
      state: state.trim().toUpperCase(),
      qty: Number.isFinite(qtyNum) && qtyNum > 0 ? qtyNum : 1,
      notes: notes.trim(),
    });
  };

  return (
    <form onSubmit={submit} style={{ padding: '12px', borderTop: `1px solid ${B.border}`, background: B.surface, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ fontFamily: "'Lexend',sans-serif", fontSize: 12, color: B.text }}>
        Who is this quote for? Zoho needs a real school or account — not a product name.
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <div style={{ gridColumn: '1 / -1' }}>
          <Field B={B} label="SCHOOL / ACCOUNT" value={school} onChange={fillFromSchool} placeholder="Lincoln High School" required list={schoolListId} />
        </div>
        <Field B={B} label="CONTACT" value={contact} onChange={fillFromContact} placeholder="Coach Smith" list={peopleListId} />
        <Field B={B} label="EMAIL" value={email} onChange={setEmail} placeholder="coach@school.edu" type="email" />
        <Field B={B} label="CITY" value={city} onChange={setCity} placeholder="Des Moines" />
        <Field B={B} label="STATE" value={state} onChange={v => setState(v.toUpperCase())} placeholder="IA" />
        {showQty ? <Field B={B} label="QTY" value={qty} onChange={setQty} type="number" /> : null}
        <div style={{ gridColumn: '1 / -1' }}>
          <Field B={B} label="NOTES" value={notes} onChange={setNotes} placeholder="Optional — bid, season, delivery" />
        </div>
      </div>
      {err ? <div style={{ fontFamily: "'Lexend',sans-serif", fontSize: 11, color: B.red }}>{err}</div> : null}
      <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
        {onCancel ? (
          <button type="button" onClick={onCancel} style={{ background: 'none', border: `1px solid ${B.border}`, color: B.muted, borderRadius: 5, padding: '7px 10px', fontSize: 8, fontFamily: "'Lexend Zetta',sans-serif", fontWeight: 700, cursor: 'pointer', letterSpacing: 0.4 }}>
            CANCEL
          </button>
        ) : null}
        <button type="submit" disabled={submitting} style={{ background: B.teal, border: 'none', color: B.white, borderRadius: 5, padding: '7px 12px', fontSize: 8, fontFamily: "'Lexend Zetta',sans-serif", fontWeight: 700, cursor: 'pointer', letterSpacing: 0.4, opacity: submitting ? 0.6 : 1 }}>
          {submitting ? 'CREATING...' : 'CREATE QUOTE IN ZOHO'}
        </button>
      </div>
      <datalist id={schoolListId}>
        {schools.map(name => <option key={name} value={name} />)}
      </datalist>
      <datalist id={peopleListId}>
        {people.map(c => {
          const name = c.fullName || `${c.firstName || ''} ${c.lastName || ''}`.trim();
          return name ? <option key={c.id || name} value={name} /> : null;
        })}
      </datalist>
    </form>
  );
}

function QuoteCreateButton({ B, label, creating, open, onToggle }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={creating}
      style={{ background: open ? B.white : B.teal, border: open ? `1px solid ${B.teal}` : 'none', color: open ? B.teal : B.white, borderRadius: 5, padding: '7px 10px', fontSize: 8, fontFamily: "'Lexend Zetta',sans-serif", fontWeight: 700, cursor: 'pointer', letterSpacing: 0.4, opacity: creating ? 0.6 : 1, flexShrink: 0, whiteSpace: 'nowrap' }}
    >
      {creating ? 'CREATING...' : open ? 'CANCEL' : label}
    </button>
  );
}

export function EdgarQuoteCard({ action, B, onCreate, creating, contacts }) {
  const [formOpen, setFormOpen] = useState(false);
  const q = action.quote || {};
  const items = q.lineItems || [];
  const warns = action.warnings || q.warnings || [];
  const revenue = q.totalRevenue || items.reduce((s, i) => s + (Number(i.quotedPrice) || 0) * (Number(i.qty) || 1), 0);
  const costTotal = q.totalCost || items.reduce((s, i) => s + (Number(i.cost) || 0) * (Number(i.qty) || 1), 0);
  const gm = q.overallGmPct != null ? q.overallGmPct : null;
  const single = items.length === 1 ? items[0] : null;
  const qty = single ? Number(single.qty) || 1 : null;
  const title = single?.name || q.customer || action.customer || 'Dealer list quote';
  const sku = single?.sku || null;
  const list = single ? Number(single.quotedPrice ?? single.ourPrice) : null;
  const cost = single ? Number(single.cost) : null;
  const itemGm = single?.gmPct != null ? single.gmPct : gm;
  const map = single?.map != null ? Number(single.map) : null;
  const schoolGuess = (q.customer && q.customer !== 'Customer' && !/^quote\s*[—-]/i.test(q.customer)) ? q.customer : '';

  return (
    <div style={{ background: B.white, border: `1px solid ${B.teal}45`, borderRadius: 10, overflow: 'hidden', boxShadow: '0 1px 0 rgba(12,123,106,0.06)' }}>
      <div style={{ padding: '12px 14px 10px', background: B.tealBg, borderBottom: `1px solid ${B.teal}22`, display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'flex-start' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontFamily: "'Lexend Zetta',sans-serif", fontSize: 8, letterSpacing: 1.4, color: B.teal, fontWeight: 700 }}>EDGAR · QUOTE</div>
          <div style={{ fontFamily: "'Russo One',sans-serif", fontSize: 16, color: B.black, marginTop: 5, lineHeight: 1.25 }}>{title}</div>
          <div style={{ fontFamily: "'Lexend',sans-serif", fontSize: 11, color: B.muted, marginTop: 4 }}>
            {sku ? <span>SKU {sku}</span> : null}
            {sku && qty > 1 ? <span> · </span> : null}
            {qty > 1 ? <span>Qty {qty}</span> : null}
            {!sku && items.length > 1 ? <span>{items.length} line items</span> : null}
          </div>
        </div>
        {onCreate ? (
          <QuoteCreateButton B={B} label="CREATE IN ZOHO" creating={creating} open={formOpen} onToggle={() => setFormOpen(o => !o)} />
        ) : null}
      </div>

      {single ? (
        <div style={{ display: 'grid', gridTemplateColumns: qty > 1 ? '1fr 1fr 1fr' : '1fr 1fr', gap: 8, padding: 12 }}>
          <Stat B={B} label="YOUR COST" value={money(cost) || '—'} hint={qty > 1 && cost != null ? `${money(cost * qty)} for ${qty}` : null} />
          <Stat B={B} label="LIST / QUOTE" value={money(list) || '—'} hint={qty > 1 && list != null ? `${money(list * qty)} for ${qty}` : null} />
          <Stat
            B={B}
            label="GROSS MARGIN"
            value={itemGm != null ? `${itemGm}%` : '—'}
            hint={itemGm != null && itemGm >= 20 ? 'Above GM floor' : itemGm != null ? 'Check GM floor' : null}
            tone={itemGm == null ? null : itemGm >= 20 ? 'good' : 'warn'}
          />
        </div>
      ) : (
        <div style={{ padding: '8px 12px 12px' }}>
          {items.map((li, i) => (
            <div key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, padding: '8px 0', borderBottom: `1px solid ${B.border}`, opacity: li.notFound ? 0.5 : 1 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontFamily: "'Lexend',sans-serif", fontSize: 12, color: B.text, fontWeight: 500 }}>{li.name}</div>
                <div style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.muted, marginTop: 2 }}>
                  {li.sku ? `SKU ${li.sku} · ` : ''}Qty {li.qty || 1}
                  {li.notFound ? ' · Not on list' : ''}
                </div>
              </div>
              <div style={{ textAlign: 'right', flexShrink: 0 }}>
                <div style={{ fontFamily: "'Russo One',sans-serif", fontSize: 13, color: B.teal }}>{li.notFound ? '—' : money(li.quotedPrice)}</div>
                <div style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.muted }}>{li.cost != null ? `cost ${money(li.cost)}` : ''}{li.gmPct != null ? ` · ${li.gmPct}% GM` : ''}</div>
              </div>
            </div>
          ))}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', paddingTop: 10 }}>
            <div style={{ fontFamily: "'Lexend Zetta',sans-serif", fontSize: 8, letterSpacing: 1, color: B.muted, fontWeight: 700 }}>QUOTE TOTAL</div>
            <div style={{ fontFamily: "'Russo One',sans-serif", fontSize: 18, color: B.teal }}>{money(revenue)}</div>
          </div>
          <div style={{ fontFamily: "'Lexend',sans-serif", fontSize: 11, color: B.muted, textAlign: 'right', marginTop: 2 }}>
            {costTotal ? `Cost ${money(costTotal)}` : ''}{gm != null ? ` · ${gm}% GM` : ''}
          </div>
        </div>
      )}

      {(map > 0 || warns.length > 0 || single?.mapFlag) && (
        <div style={{ padding: '0 12px 12px', display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {map > 0 ? (
            <span style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.yellow, background: B.yellowBg, borderRadius: 99, padding: '3px 8px' }}>
              MAP {money(map)}{single?.mapFlag ? ' · at floor' : ''}
            </span>
          ) : (
            <span style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.muted, background: B.surface, borderRadius: 99, padding: '3px 8px' }}>No MAP on file</span>
          )}
          {warns.map((w, i) => (
            <span key={i} style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.yellow, background: B.yellowBg, borderRadius: 99, padding: '3px 8px' }}>⚠ {w}</span>
          ))}
        </div>
      )}
      {!map && !warns.length && single && !single.mapFlag ? (
        <div style={{ padding: '0 12px 12px' }}>
          <span style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.muted, background: B.surface, borderRadius: 99, padding: '3px 8px' }}>No MAP restriction</span>
        </div>
      ) : null}

      {formOpen && onCreate ? (
        <ZohoQuoteForm
          B={B}
          contacts={contacts}
          showQty={!!single}
          submitting={creating}
          defaults={{ school: schoolGuess, qty: qty || 1 }}
          onCancel={() => setFormOpen(false)}
          onSubmit={fields => onCreate(fields)}
        />
      ) : null}
    </div>
  );
}

const TONE_COLOR = { good: 'green', warn: 'yellow', bad: 'red', muted: 'muted' };
const VARIANT_STOCK = { in_stock: 'In stock', out_of_stock: 'Out of stock', backorder: 'Backorder', discontinued: 'Discontinued' };

function TileLink({ B, href, children }) {
  const safe = safeHref(href);
  if (!safe) return <span>{children}</span>;
  return (
    <a href={safe} target="_blank" rel="noopener noreferrer" style={{ color: B.teal, textDecoration: 'none', fontWeight: 600 }}>
      {children} ↗
    </a>
  );
}

function Figure({ B, label, value, wide }) {
  if (!value) return null;
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, minWidth: 0, gridColumn: wide ? '1 / -1' : undefined }}>
      <span style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.muted }}>{label}</span>
      <span style={{ fontFamily: "'Lexend',sans-serif", fontSize: 11, color: B.black, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{value}</span>
    </div>
  );
}

const tagStyle = (B, color, bg) => ({
  fontFamily: "'Lexend Zetta',sans-serif", fontSize: 7.5, letterSpacing: 0.8, fontWeight: 700,
  color, background: bg, borderRadius: 99, padding: '2px 6px', whiteSpace: 'nowrap',
});

/**
 * Scout product tile (TODO_scout-product-recommend.md §4a): image on top, details below.
 * Compact by default (~290px); "More" opens it in place with every price as a full range,
 * each variant (pick one to quote it), PIM notes and every vendor's cost with its link.
 * `wide` / an open quote form make it span the whole tile row; `footer` renders below.
 */
export function ScoutPriceCard({ action, B, onQuote, creating, contacts, wide, footer }) {
  const [expanded, setExpanded] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [picked, setPicked] = useState(null);
  const item = action.item || {};
  const variants = Array.isArray(item.variants) ? item.variants : [];
  const variant = picked ? variants.find(v => v.sku === picked) || null : null;
  const fig = tileFigures(variant ? quoteItemFor(item, variant) : item);
  const stock = stockLine(item);
  const tier = tierTagOf(item);
  const status = statusTagOf(item);
  const block = quoteBlockReason(item, variant);
  const vendors = Array.isArray(item.vendors) ? item.vendors : [];
  const notes = Array.isArray(item.notes) ? item.notes : [];
  const closeMatches = Array.isArray(item.closeMatches) ? item.closeMatches : [];
  const shownNote = variantsShownNote(item);
  const canPick = !item.exactVariant && variants.length > 1;
  const mode = expanded ? 'full' : 'compact';
  const vline = variant ? [optionLabelOf(variant.options), variant.sku].filter(Boolean).join(' · ') : variantLine(item);

  const toggleQuote = () => {
    if (block) {
      setExpanded(true);
      return;
    }
    setFormOpen(o => !o);
  };

  return (
    <div style={{ gridColumn: wide || formOpen ? '1 / -1' : undefined, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
      <div style={{ background: B.white, border: `1px solid ${B.border}`, borderRadius: footer ? '10px 10px 0 0' : 10, overflow: 'hidden', display: 'flex', flexDirection: wide || formOpen ? 'row' : 'column', flexWrap: 'wrap' }}>
        <div style={{ height: expanded ? 140 : 100, flex: wide || formOpen ? '0 0 160px' : 'none', background: B.surface, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          {item.imageUrl
            ? <img src={item.imageUrl} alt="" loading="lazy" style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />
            : <span style={{ fontFamily: "'Russo One',sans-serif", fontSize: 28, color: B.border }}>{String(item.name || '?').charAt(0)}</span>}
        </div>

        <div style={{ padding: '8px 10px 10px', display: 'flex', flexDirection: 'column', gap: 5, flex: 1, minWidth: 200 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
            {tier ? <span style={tagStyle(B, B.teal, B.tealBg)}>{tier}</span> : null}
            {status ? <span style={tagStyle(B, B.yellow, B.yellowBg)}>{status.toUpperCase()}</span> : null}
            <span style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B[TONE_COLOR[stock.tone]] || B.muted }}>● {stock.text}</span>
          </div>

          <div
            title={item.name}
            style={{
              fontFamily: "'Russo One',sans-serif", fontSize: 13, color: B.black, lineHeight: 1.3,
              ...(expanded ? {} : { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }),
            }}
          >
            {item.name || 'Product'}
          </div>

          <div style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.muted, display: 'flex', flexWrap: 'wrap', gap: '0 6px' }}>
            {item.pimCode ? <TileLink B={B} href={item.url}>{item.pimCode}</TileLink> : item.sku ? <span>{item.sku}</span> : null}
            {item.supplier ? <TileLink B={B} href={item.vendorUrl}>{item.supplier}</TileLink> : null}
          </div>
          {vline ? <div style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.textMid }}>{vline}</div> : null}

          <div style={{ borderTop: `1px solid ${B.border}`, margin: '2px 0' }} />

          <div style={{ display: 'grid', gridTemplateColumns: expanded ? '1fr' : '1fr 1fr', gap: '3px 10px' }}>
            <Figure B={B} label="B2B" value={fig.b2b?.[mode] || 'No price'} />
            <Figure B={B} label="Cost" value={fig.cost?.[mode]} />
            {fig.total ? <Figure B={B} label={`×${item.quantity}`} value={fig.total[mode]} /> : null}
            <Figure B={B} label="GM" value={fig.gm?.[mode]} />
            <Figure B={B} label="MAP" value={fig.map?.[mode]} />
          </div>

          {expanded ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
              {canPick ? (
                <div>
                  <div style={{ fontFamily: "'Lexend Zetta',sans-serif", fontSize: 7.5, letterSpacing: 1, color: B.muted, fontWeight: 700, marginBottom: 4 }}>
                    VARIANTS{block && !variant ? ' — PICK ONE TO QUOTE' : ''}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 180, overflowY: 'auto' }}>
                    {variants.map(v => (
                      <button
                        key={v.sku}
                        type="button"
                        aria-pressed={picked === v.sku}
                        onClick={() => setPicked(p => (p === v.sku ? null : v.sku))}
                        style={{
                          display: 'grid', gridTemplateColumns: '1fr auto auto', gap: 6, alignItems: 'center', textAlign: 'left',
                          border: 'none', borderRadius: 4, padding: '3px 6px', cursor: 'pointer',
                          background: picked === v.sku ? B.tealBg : B.surface,
                          fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.text,
                        }}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{optionLabelOf(v.options) || v.sku}</span>
                        <span style={{ fontWeight: 600 }}>{v.price != null ? money(v.price) : 'no price'}</span>
                        <span
                          title={VARIANT_STOCK[v.stock] || 'Stock unknown'}
                          aria-label={VARIANT_STOCK[v.stock] || 'Stock unknown'}
                          style={{ color: v.stock === 'in_stock' ? B.green : v.stock === 'out_of_stock' ? B.red : B.muted }}
                        >
                          ●
                        </span>
                      </button>
                    ))}
                  </div>
                  {shownNote ? <div style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.muted, marginTop: 3 }}>{shownNote}</div> : null}
                </div>
              ) : null}

              {closeMatches.length ? (
                <div style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.muted }}>
                  Close matches: {closeMatches.join(' · ')}
                </div>
              ) : null}

              {notes.length ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {notes.map(n => (
                    <div key={n} style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.textMid, lineHeight: 1.4 }}>• {n}</div>
                  ))}
                </div>
              ) : null}

              {vendors.length ? (
                <div>
                  <div style={{ fontFamily: "'Lexend Zetta',sans-serif", fontSize: 7.5, letterSpacing: 1, color: B.muted, fontWeight: 700, marginBottom: 4 }}>VENDOR COSTS</div>
                  {vendors.map((v, i) => (
                    <div key={`${v.name}-${i}`} style={{ display: 'flex', justifyContent: 'space-between', gap: 6, fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.text, padding: '2px 0' }}>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        <TileLink B={B} href={v.url}>{v.name}</TileLink>
                        {v.preferred ? <span style={{ color: B.muted }}> · preferred</span> : null}
                        {v.cheapest ? <span style={{ color: B.green }}> · cheapest</span> : null}
                      </span>
                      <span style={{ fontWeight: 600 }}>{money(v.cost)}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginTop: 4 }}>
            {onQuote && item.list != null ? (
              <QuoteCreateButton B={B} label="QUOTE" creating={creating} open={formOpen} onToggle={toggleQuote} />
            ) : <span />}
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(e => !e)}
              style={{ background: 'none', border: 'none', color: B.teal, cursor: 'pointer', fontFamily: "'Lexend',sans-serif", fontSize: 10, fontWeight: 600 }}
            >
              {expanded ? 'Less ▴' : 'More ▾'}
            </button>
          </div>
          {block && expanded && !formOpen && item.list != null ? (
            <div style={{ fontFamily: "'Lexend',sans-serif", fontSize: 10, color: B.yellow }}>{block}</div>
          ) : null}
        </div>
      </div>

      {formOpen && onQuote ? (
        <ZohoQuoteForm
          B={B}
          contacts={contacts}
          showQty
          submitting={creating}
          defaults={{ qty: item.quantity || 1 }}
          onCancel={() => setFormOpen(false)}
          onSubmit={fields => {
            // Check again: a size can be unpicked while the form is open
            if (quoteBlockReason(item, variant)) {
              setFormOpen(false);
              setExpanded(true);
              return;
            }
            onQuote(fields, variant ? { ...action, item: quoteItemFor(item, variant) } : action);
          }}
        />
      ) : null}
      {footer}
    </div>
  );
}

export function assistantBubbleText(content, actions) {
  const hasQuoteCard = (actions || []).some(a => a.type === 'edgar_quote' && a.quote);
  const hasPriceCard = (actions || []).some(a => a.type === 'st1_price' && a.item);
  return chatFollowUp(content, { hasQuoteCard, hasPriceCard });
}
