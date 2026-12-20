"""Nightly: download one full price file per chain (a big branch), match our catalog by name, write prices.json."""
import glob, gzip, io, json, os, re, statistics, sys, time, traceback, zipfile
from xml.etree import ElementTree as ET

from il_supermarket_scarper.scrappers_factory import ScraperFactory

CHAINS = {  # app chain name -> scraper
    'רמי לוי': 'RAMI_LEVY',
    'שופרסל דיל': 'SHUFERSAL',
    'אושר עד': 'OSHER_AD',
    'יוחננוף': 'YOHANANOF',
    'ויקטורי': 'VICTORY_NEW_SOURCE',
    'קרפור היפר': 'YAYNO_BITAN_AND_CARREFOUR',
    'מחסני השוק': 'MAHSANI_ASHUK_NEW_SOURCE',
    'טיב טעם': 'TIV_TAAM',
    'סלאח דבאח': 'SALACH_DABACH',
    'קשת טעמים': 'KESHET',
    'חצי חינם': 'HAZI_HINAM',
    'קינג סטור': 'KING_STORE',
}
ONLY = [c for c, v in CHAINS.items() if v in sys.argv[1:]] or list(CHAINS)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CAT = json.load(open(os.path.join(ROOT, 'tools', 'catalog.json'), encoding='utf-8'))
OUT = os.path.join(ROOT, 'prices.json')
HIST_OUT = os.path.join(ROOT, 'history.json')

# ---------- text matching ----------
STRIP = re.compile(r'[״׳"\'`´’‘\(\)\[\]\.,/\\\-_+*:;!?|]')
def norm(s):
    s = STRIP.sub(' ', s or '').replace('%', '% ').lower()
    return re.sub(r'\s+', ' ', s).strip()
def toks(s):
    out = []
    for t in norm(s).split():
        if len(t) >= 4 and t[0] in 'הבול' and not t[1:].isdigit():
            out.append(t[1:])
        out.append(t)
    return out
def ttoks(s):  # base tokens for the catalog name (no prefix-stripped duplicates)
    res = []
    for t in norm(s).split():
        if t.startswith('וו') and len(t) >= 4:  # catalog names are canonical: only fold double-vav spelling
            t = t[1:]
        res.append(t)
    return res
FINALS = str.maketrans('ךםןףץ', 'כמנפצ')
def stem(t):
    t = t.translate(FINALS)
    if len(t) >= 5 and t[-1] == 'י':
        t = t[:-1]
    if len(t) >= 5 and t[-2:] in ('ות', 'ימ'):
        return t[:-2]
    if len(t) >= 4 and t[-1] in 'הת':
        return t[:-1]
    return t
UNITS = {'גרם', 'גר', 'קג', 'ק"ג', 'ליטר', 'מל', 'יח', 'מ"ל', 'ל', 'ג', 'קילו', 'אריזה', 'מארז', 'ארוז', 'בתפזורת', 'שקיל', 'טרי', 'טריים', 'טריה'}
def tmatch(t, itset, itstr):
    if t not in itset and not any(ch.isdigit() for ch in t) and len(t) >= 4:
        st = stem(t)
        if any(stem(x) == st for x in itset):
            return True
    if t in itset:
        return True
    if any(ch.isdigit() for ch in t):
        return False
    return len(t) >= 3 and (' ' + t) in (' ' + itstr)

CT_STOP = {'בקופסה', 'בקופסא', 'קופסה', 'קופסא', 'טרי', 'טריים', 'טריה'}
# words that turn a basic product into something else (dried apple, candy, spice mix...) unless the catalog name asks for them
BAD = {'מיובש', 'מיובשים', 'מיובשת', 'בסירופ', 'סירופ', 'חתוך', 'חתוכים', 'מעושן', 'מעושנת', 'מתובל', 'מתובלים', 'במרינדה', 'מרינדה',
       'תבליני', 'תבלין', 'טבעות', 'אבקה', 'רסק', 'שימורים', 'שרי', 'מהצומח', 'ביונד', 'צמחי', 'דיאט', 'סוכריות', 'סוכריה', 'סוכרזית',
       'סוכרה', 'נרות', 'למאור', 'טורטיות', 'טורטיה', 'תבנית', 'חליטת', 'חליטה', 'מקלות', 'ממרח', 'סלט', 'אורגני', 'ללג', 'גלוטן',
       'קפוא', 'קפואה', 'קפואים', 'בוט', 'עשירייה', 'מארז', 'שישיה', 'שישית', 'תריס', 'פחיות'}
SUFFIX_OK = {'', 'ים', 'ות', 'ה', 'י', 'ת', 'יות', 'יים'}
# per-catalog-item negatives: words in a store item that mean it is a different product
NEG = {
 'אשל': ('דבש',), 'מטרנה': ('דייס', 'דייסת', 'סולת', 'אורז', 'חטיף'),
 'סימילק': ('דייס', 'סולת'), 'אנטריקוט': ('בורגר', 'נקניק', 'קפוא', 'המבורגר'),
 'המבורגרים': ('לחמני', 'לחמנ'), 'סלמון': ('בשמן', 'קופס', 'טחון', 'קנול', 'ממרח', 'פטה'),
 'שניצל': ('לחמני',), 'תמרים': ('כבוש',), 'אבוקדו': ('שמן',),
}

def best_price(name, aisle, items):
    ct = ttoks(name)
    if len(ct) > 1:
        ct = [t for t in ct if t not in CT_STOP] or ct
    if not ct:
        return None
    head = ct[0]
    cands = []
    for it in items:
        first2 = it['ns'].split()[:2]
        f2 = set(first2) | {t[1:] for t in first2 if len(t) >= 4 and t[0] in 'הבול'}
        if head not in f2 and stem(head) not in {stem(x) for x in f2} and not any(x.startswith(head) and x[len(head):] in SUFFIX_OK for x in first2 if len(head) >= 3):
            continue
        if any(w in BAD and w not in ct for w in it['ns'].split()):
            continue
        neg = NEG.get(head) or NEG.get(name)
        if neg and any(bad in it['ns'] for bad in neg):
            continue
        hit = sum(1 for t in ct if tmatch(t, it['ts'], it['ns']))
        sc = hit / len(ct)
        if sc < 0.67:
            continue
        words = [w for w in it['ns'].split() if not any(ch.isdigit() for ch in w) and w not in UNITS]
        extra = max(0, len(words) - hit)
        cands.append((sc, extra * 100 + len(it['ns']), it))
    if not cands:
        return None
    multi = lambda c: bool(re.search(r'\d\s*[*x×]\s*\d', c[2]['n']))
    if not re.search(r'\d', name) and any(not multi(c) for c in cands):
        cands = [c for c in cands if not multi(c)]
    if aisle == 0 and any(c[2]['w'] for c in cands):
        cands = [c for c in cands if c[2]['w']]
    if any(c[2]['ns'].startswith(head) for c in cands):  # e.g. ג'ינג'ר should not match "חליטת ג'ינג'ר"
        cands = [c for c in cands if c[2]['ns'].startswith(head)]
    top = max(c[0] for c in cands)
    lead = lambda c: 0 if c[2]['ns'].startswith(head) else 1
    pool = sorted([c for c in cands if c[0] == top], key=lambda c: (lead(c), c[1]))[:7]
    prices = sorted(c[2]['p'] for c in pool)
    med = statistics.median(prices)
    rep = min(pool, key=lambda c: abs(c[2]['p'] - med))[2]
    return {'p': round(med, 2), 'n': rep['n'][:60], 'k': rep['code'], 'm': round(top, 2), 'c': len(pool),
            '_ks': {c[2]['code'] for c in cands if c[0] == top and c[2]['code']}}

# ---------- XML parsing ----------
def opener(path):
    raw = open(path, 'rb').read()
    if raw[:2] == b'\x1f\x8b':
        raw = gzip.decompress(raw)
    if raw[:2] == b'PK':
        z = zipfile.ZipFile(io.BytesIO(raw))
        raw = z.read(z.namelist()[0])
    return raw

def parse(path):
    raw = opener(path)
    items, store = [], ''
    for ev, el in ET.iterparse(io.BytesIO(raw), events=('end',)):
        tag = el.tag.split('}')[-1].lower()
        if tag in ('storeid', 'storename') and not store and el.text:
            store = el.text.strip()
        if tag not in ('item', 'product'):
            continue
        f = {c.tag.split('}')[-1].lower(): (c.text or '').strip() for c in el}
        name = f.get('itemname') or f.get('itemnm') or f.get('manufactureritemdescription') or ''
        try:
            price = float(f.get('itemprice') or f.get('price') or 0)
        except ValueError:
            price = 0
        w = (f.get('bisweighted') or f.get('isweighted') or '0').strip() in ('1', 'true')
        if name and 0.3 <= price <= 1000:
            items.append({'n': name, 'p': price, 'code': f.get('itemcode', ''), 'w': w,
                          'ns': norm(name), 'ts': set(toks(name))})
        el.clear()
    return items, store

def store_of(fname):
    parts = os.path.basename(fname).split('.')[0].split('-')
    for i, x in enumerate(parts):
        if re.fullmatch(r'\d{8,14}', x) and i > 0 and parts[i - 1].isdigit():
            return int(parts[i - 1])
    return None

def parse_promos(path):
    raw = opener(path)
    today = time.strftime('%Y-%m-%d')
    promos = {}
    for ev, el in ET.iterparse(io.BytesIO(raw), events=('end',)):
        tag = el.tag.split('}')[-1].lower()
        if tag not in ('promotion', 'sale'):
            continue
        f, codes = {}, set()
        for c in el.iter():
            t = c.tag.split('}')[-1].lower()
            v = (c.text or '').strip()
            if t == 'itemcode' and v:
                codes.add(v)
            elif v and t not in f:
                f[t] = v
        el.clear()
        end = (f.get('promotionenddate') or '')[:10]
        if not codes or (end and end < today):
            continue
        if f.get('additionaliscoupon') in ('1', 'true') or f.get('additionalrestrictions') in ('1', 'true'):
            continue
        desc = re.sub(r'\s+', ' ', f.get('promotiondescription') or '').strip()
        try:
            dp = float(f.get('discountedprice') or 0)
            mq = float(f.get('minqty') or 1) or 1
        except ValueError:
            continue
        if not desc or dp <= 0 or len(codes) > 400:
            continue
        club = (f.get('clubid') or '0').strip() not in ('0', '', '0 - כלל הלקוחות')
        pr = {'d': desc[:60], 'q': int(mq) if mq == int(mq) else round(mq, 2), 'p': round(dp, 2), 'e': end, 'cl': 1 if club else 0}
        for k in codes:
            old = promos.get(k)
            if not old or pr['p'] / pr['q'] < old['p'] / old['q']:
                promos[k] = pr
    return promos

def fetch(chain, scr, ftype='PRICE_FULL_FILE', key='pricefull', store_id=None, min_size=200_000):
    cls = ScraperFactory.get(scr) if hasattr(ScraperFactory, 'get') else getattr(ScraperFactory, scr).value
    out = os.path.join(ROOT, 'dumps', scr + ('' if key == 'pricefull' else '_' + key))
    os.makedirs(out, exist_ok=True)
    before = set(glob.glob(out + '/**/*', recursive=True))
    from il_supermarket_scarper.engines import engine as _eng
    s = cls(file_output=_eng.DiskFileOutput(storage_path=out))
    import inspect
    r = s.scrape(limit=1, files_types=[ftype], min_size=min_size, store_id=store_id, filter_null=True, filter_zero=True)
    print(f'[{chain}] scrape returned {type(r).__name__}')
    if inspect.isasyncgen(r) or inspect.iscoroutine(r):
        import asyncio
        async def _drain(x):
            if inspect.iscoroutine(x):
                return await x
            return [y async for y in x]
        r = asyncio.run(_drain(r))
    elif hasattr(r, '__next__'):
        r = list(r)
    print(f'[{chain}] result: {str(r)[:600]}')
    files = [f for f in glob.glob(out + '/**/*', recursive=True) if os.path.isfile(f) and f not in before]
    files = [f for f in files if key in os.path.basename(f).lower()]
    return sorted(files, key=os.path.getsize, reverse=True)

def main():
    prev, prevdoc = {}, {}
    if os.path.exists(OUT):
        try:
            prevdoc = json.load(open(OUT, encoding='utf-8'))
            prev = prevdoc.get('chains', {})
        except Exception:
            prev = {}
    res = dict(prev)
    refreshed = 0
    # Per-chain failure reasons, written into prices.json so a chain that
    # silently stops refreshing (e.g. laibcatalog chains, whose catalog is
    # empty between midnight and the ~08:00 IL republish — our nightly runs
    # 04:30 IL) is diagnosable from the committed file, not only CI logs.
    failures = dict(prevdoc.get('failures', {})) if isinstance(prevdoc.get('failures'), dict) else {}
    for chain in ONLY:
        scr = CHAINS[chain]
        t0 = time.time()
        try:
            files = fetch(chain, scr)
            if not files:
                print(f'[{chain}] no files')
                failures[chain] = {'t': int(time.time()), 'why': 'no files returned by scraper'}
                continue
            items, store = parse(files[0])
            print(f'[{chain}] file={os.path.basename(files[0])} items={len(items)} store={store}')
            if len(items) < 500:
                print(f'[{chain}] too few items, keeping previous')
                failures[chain] = {'t': int(time.time()), 'why': f'too few items ({len(items)}) in {os.path.basename(files[0])}'}
                continue
            got = {}
            for row in CAT['items']:
                m = best_price(row['n'], row['c'], items)
                if m:
                    got[row['n']] = m
            try:
                sid = store_of(files[0])
                pf = fetch(chain, scr, 'PROMO_FULL_FILE', 'promofull', sid, 1000)
                promos = parse_promos(pf[0]) if pf else {}
                np = 0
                for n, m in got.items():
                    nst = {stem(t) for t in ttoks(n) if len(t) >= 2}
                    def _ok(pr):
                        if 'בקני' in pr['d'] or pr['q'] > 6:
                            return False
                        dst = {stem(t) for t in toks(pr['d'])}
                        pre = {t[:4] for t in ttoks(n) if len(t) >= 4}
                        return bool(nst & dst) or any(t in pr['d'] for t in ttoks(n) if len(t) >= 3) or any(t[:4] in pre for t in toks(pr['d']) if len(t) >= 4)
                    hits = [promos[k] for k in m['_ks'] if k in promos and _ok(promos[k])]
                    if hits:
                        b0 = min(hits, key=lambda x: x['p'] / x['q'])
                        if b0['p'] / b0['q'] < m['p'] * 0.97:
                            m['s'] = b0; np += 1
                print(f'[{chain}] promos file={pf and os.path.basename(pf[0])} store={sid} codes={len(promos)} on-catalog={np}')
            except Exception:
                print(f'[{chain}] promos FAILED'); traceback.print_exc()
            for m in got.values():
                m.pop('_ks', None)
            refreshed += 1
            failures.pop(chain, None)
            res[chain] = {'store': store, 'file': os.path.basename(files[0]), 't': int(time.time()), 'items': got}
            print(f'[{chain}] matched {len(got)}/{len(CAT["items"])} in {time.time()-t0:.0f}s')
            for k in list(got)[:8]:
                print('   ', k, '->', got[k]['n'], got[k]['p'])
        except Exception as e:
            print(f'[{chain}] FAILED'); traceback.print_exc()
            failures[chain] = {'t': int(time.time()), 'why': f'{type(e).__name__}: {e}'[:300]}
    if refreshed == 0:
        # Morning retry (PRICES_SOFT): the target chains simply have not published
        # their price file yet — that is expected, not a failure. Exit 0 so the run
        # is not marked red; the nightly data is left untouched either way.
        if os.environ.get('PRICES_SOFT', '').lower() in ('1', 'yes', 'true'):
            print('no chain refreshed yet (soft retry) — leaving prices.json untouched')
            return
        print('ERROR: no chain refreshed; leaving prices.json untouched', file=sys.stderr)
        sys.exit(1)
    print(f'refreshed {refreshed}/{len(ONLY)} chains')
    # price changes vs the previous run (same chain and same branch only)
    now = int(time.time())
    changes = []
    for chain, cur in res.items():
        old = prev.get(chain)
        if not old or old is cur or old.get('store') != cur.get('store'):
            continue
        for n, v in cur['items'].items():
            o = old['items'].get(n)
            if not o or not o.get('p') or o.get('k') != v.get('k'):
                continue
            a, b = float(o['p']), float(v['p'])
            if abs(b - a) >= 0.3 and abs(b - a) / a >= 0.03:
                changes.append({'ch': chain, 'n': n, 'old': a, 'new': b})
    changes.sort(key=lambda c: -abs(c['new'] - c['old']) / c['old'])
    hist = [h for h in prevdoc.get('history', []) if now - h.get('t', 0) < 30 * 86400]
    if changes:
        hist.insert(0, {'t': now, 'list': changes[:300]})
    print(f'changes: {len(changes)}')
    json.dump({'updated': now, 'changes': {'t': now, 'count': len(changes), 'list': changes[:300]}, 'history': hist[:30], 'failures': failures, 'chains': res},
              open(OUT, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))

    # --- per-product daily price history (separate file, kept lean) ---
    # Today's cheapest price per catalog product, taken across chains that are fresh
    # (updated within ~2 days), so stale chains don't pollute the series.
    # The chain that offered that cheapest price is recorded alongside it in a
    # parallel top-level 'chains' map: {product: [[date, chain], ...]}.
    # 'series' keeps its exact legacy shape ({product: [[date, price], ...]}), so
    # existing clients (trendOf reads 'series') ignore 'chains' entirely.
    # Days recorded before this change simply have no 'chains' entry: the chain
    # for a past day is unknown and is never backfilled or guessed.
    try:
        today = time.strftime('%Y-%m-%d', time.gmtime(now))
        fresh_cut = now - 2 * 86400
        today_min = {}  # product -> (cheapest price, chain offering it)
        for chain in sorted(res):  # sorted: deterministic winner on exact price ties
            cur = res[chain]
            if not cur or cur.get('t', 0) < fresh_cut:
                continue
            for n, v in cur.get('items', {}).items():
                p = v.get('p')
                if not p:
                    continue
                p = round(float(p), 2)
                if n not in today_min or p < today_min[n][0]:
                    today_min[n] = (p, chain)
        hdoc = {}
        if os.path.exists(HIST_OUT):
            try:
                hdoc = json.load(open(HIST_OUT, encoding='utf-8'))
            except Exception:
                hdoc = {}
        series = hdoc.get('series', {})
        chains = hdoc.get('chains', {})
        if not isinstance(chains, dict):
            chains = {}
        for n, (p, chain) in today_min.items():
            s = series.get(n, [])
            c = chains.get(n, [])
            if not isinstance(c, list):
                c = []
            if s and s[-1][0] == today:
                # Same-day re-run: keep cheapest. Only claim this run's chain when
                # its price is the stored minimum (<=); if an earlier run today was
                # cheaper, its chain (if recorded) stands, otherwise stay unknown.
                if p <= s[-1][1]:
                    s[-1][1] = p
                    if c and c[-1][0] == today:
                        c[-1][1] = chain
                    else:
                        c.append([today, chain])
            else:
                s.append([today, p])
                if c and c[-1][0] == today:
                    c[-1][1] = chain
                else:
                    c.append([today, chain])
            series[n] = s[-60:]  # keep ~2 months
            chains[n] = c[-60:]
        # drop products not seen for a long while to keep the file small
        series = {n: s for n, s in series.items() if s and (now - time.mktime(time.strptime(s[-1][0], '%Y-%m-%d'))) < 75 * 86400}
        chains = {n: c for n, c in chains.items() if n in series and c}
        json.dump({'updated': now, 'series': series, 'chains': chains},
                  open(HIST_OUT, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
        print(f'history: {len(series)} products, {len(today_min)} priced today')
    except Exception:
        print('history FAILED'); traceback.print_exc()

if __name__ == '__main__':
    main()
