// NooXGFree Background Service Worker - Developed by NooXRii

const EPIC_FREE_GAMES_URL = 'https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=tr&country=TR&allowCountries=TR';
const EPIC_PURCHASE_URL = 'https://store.epicgames.com/purchase';
const EPIC_STORE_ORIGIN = 'https://store.epicgames.com';
const EPIC_COUNTRY = 'TR';
const STEAM_SPECIALS_URL = 'https://store.steampowered.com/search/?maxprice=free&specials=1';
const STEAM_LICENSES_URL = 'https://store.steampowered.com/account/licenses/';
const FAB_LIMITED_TIME_FREE_URL_TR = 'https://www.fab.com/tr/limited-time-free';

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  fetchFreeGames();
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  fetchFreeGames();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'checkGames' || alarm.name === 'rollover') fetchFreeGames();
});

// Alarmlar tarayıcı yeniden başlayınca silinebilir; yoksa yeniden oluştur
function ensureAlarm() {
  chrome.alarms.get('checkGames', (alarm) => {
    if (!alarm) chrome.alarms.create('checkGames', { periodInMinutes: 120 });
  });
}
ensureAlarm();

// Tarayıcı, 30 saniye boyunca eklenti API'si çağrılmazsa service worker'ı durdurur. Uzun işler (tarama, alma,
// captcha beklemesi) popup kapansa da bitsin diye iş sürerken düzenli olarak hafif bir çağrı yapılır.
let keepAliveJobs = 0;
let keepAliveTimer = null;
async function withKeepAlive(job) {
  if (keepAliveJobs++ === 0) keepAliveTimer = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  try {
    return await job();
  } finally {
    if (--keepAliveJobs === 0) clearInterval(keepAliveTimer);
  }
}

// Aynı anda tek tarama: kurulum + popup aynı anda tetiklerse Discord'a çift mesaj gitmesin
let scanPromise = null;
function fetchFreeGames() {
  if (!scanPromise) scanPromise = withKeepAlive(runScan).finally(() => { scanPromise = null; });
  return scanPromise;
}

// Uzun süre yanıt vermeyen istekler service worker'ı askıda bırakmasın
async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const isStillActive = (g) => typeof g?.endDate !== 'number' || g.endDate > Date.now();

const PLATFORMS = ['epic', 'steam', 'fab'];
const allOf = (games) => PLATFORMS.flatMap(k => games?.[k] || []).filter(g => g?.url);

// Bu süre boyunca listede hiç görünmeyen oyun tekrar bedava olursa yeniden "yeni" sayılır
const SEEN_TTL_MS = 14 * 86400000;

async function runScan() {
  try {
    const before = await chrome.storage.local.get(['games']);
    const [epic, steamGames, fabGames] = await Promise.all([
      fetchEpic(),
      fetchSteamGames(before.games?.steam || []),
      fetchFabLimitedTimeFree()
    ]);
    const fetched = { epic: epic && epic.games, steam: steamGames, fab: fabGames };

    // Kayıtlar istekler bittikten sonra okunur: tarama sürerken popup açıldıysa "Yeni" etiketleri geri gelmesin
    const prev = await chrome.storage.local.get(['games', 'seenAt', 'seenUrls', 'pendingDiscord', 'discordWebhookUrl', 'notifyEnabled', 'lang']);
    const prevGames = prev.games || {};
    const now = Date.now();

    // Kalıcı "görülmüş" kaydı (url -> listede son görüldüğü an): bir platform geçici olarak hata verirse
    // aynı oyunlar tekrar "yeni" sayılıp Discord'a tekrar gitmesin. seenUrls: eski sürümün listesi.
    const seenAt = {};
    (prev.seenUrls || []).forEach(url => { seenAt[url] = now; });
    for (const [url, ts] of Object.entries(prev.seenAt || {})) {
      if (now - ts < SEEN_TTL_MS) seenAt[url] = ts;
    }
    allOf(prevGames).forEach(g => { seenAt[g.url] = now; });

    // Popup açılana kadar "Yeni" etiketi korunur; yoksa bir sonraki taramada kullanıcı görmeden kaybolur
    const unseenUrls = new Set(allOf(prevGames).filter(g => g.isNew).map(g => g.url));

    // null = o platformun çekimi başarısız oldu → eski veriyi koru (listeyi boşaltma)
    const errors = PLATFORMS.filter(k => fetched[k] === null);
    const newlyFoundGames = PLATFORMS.flatMap(k => fetched[k] || []).filter(g => !seenAt[g.url]);
    const allGames = {
      upcoming: epic ? epic.upcoming : (prevGames.upcoming || []),
      errors,
      lastUpdate: errors.length < PLATFORMS.length ? now : (prevGames.lastUpdate || null)
    };
    for (const k of PLATFORMS) {
      allGames[k] = fetched[k] === null
        ? (prevGames[k] || [])
        : fetched[k].map(g => ({ ...g, isNew: !seenAt[g.url] || unseenUrls.has(g.url) }));
    }
    allOf(allGames).forEach(g => { seenAt[g.url] = now; });

    // Önceki taramada gönderilemeyenler + yeni oyunlar
    const newUrls = new Set(newlyFoundGames.map(g => g.url));
    const toSend = prev.discordWebhookUrl
      ? [...(prev.pendingDiscord || []).filter(g => isStillActive(g) && !newUrls.has(g.url)), ...newlyFoundGames]
      : [];

    // Gönderilecekler oyunlarla birlikte yazılır: gönderim yarıda kesilirse sonraki tarama tamamlar
    await chrome.storage.local.set({ games: allGames, seenAt, pendingDiscord: toSend });
    await chrome.storage.local.remove('seenUrls');
    scheduleRollover(allGames);

    console.log(`[SİSTEM] Tarama bitti. ${newlyFoundGames.length} adet yeni oyun bulundu.`);

    if (toSend.length > 0) {
      const failed = await sendToDiscord(prev.discordWebhookUrl, toSend);
      await chrome.storage.local.set({ pendingDiscord: failed });
    }

    await syncOwned();
    await updateBadge();
    if (prev.notifyEnabled) await notifyNewGames(newlyFoundGames, prev.lang);

    return allGames;
  } catch (err) {
    console.error("[HATA] fetchFreeGames içinde bir sorun oluştu:", err);
  }
}

// Rozet: popup açılana kadar görülmemiş, süresi dolmamış ve kütüphanede olmayan oyunların sayısı
async function updateBadge() {
  const { games, claimedGames } = await chrome.storage.local.get(['games', 'claimedGames']);
  const count = allOf(games).filter(g => g.isNew && isStillActive(g) && !claimedGames?.[g.url]).length;
  chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#00D964' });
}

// 2 saatlik taramayı beklemeden, bir promosyonun başladığı/bittiği andan hemen sonra tarar
function scheduleRollover(games) {
  const now = Date.now();
  const starts = (games.upcoming || []).map(g => g.startDate);
  const changes = [...starts, ...allOf(games).map(g => g.endDate)]
    .filter(ts => typeof ts === 'number' && ts > now)
    .map(ts => ts + 2 * 60000);
  // Başlamış olması gereken oyun hâlâ gelmediyse (Epic listeyi geç güncelleyebilir) kısa aralıkla yeniden bakılır
  if (starts.some(ts => ts <= now && now - ts < 30 * 60000)) changes.push(now + 5 * 60000);
  if (changes.length > 0) chrome.alarms.create('rollover', { when: Math.min(...changes) });
}

// ---------- Masaüstü bildirimi (isteğe bağlı, izin ayarlardan verilir) ----------

const NOTIFY_TITLE = { tr: 'Yeni bedava içerik', en: 'New free content', de: 'Neuer Gratis-Inhalt' };

async function notifyNewGames(games, lang) {
  if (!chrome.notifications || games.length === 0) return;
  const { claimedGames } = await chrome.storage.local.get(['claimedGames']);
  // Kimlik olarak adres kullanılır: tıklanınca o sayfa açılır
  for (const game of games.filter(g => !claimedGames?.[g.url]).slice(0, 5)) {
    chrome.notifications.create(game.url, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: `${NOTIFY_TITLE[lang] || NOTIFY_TITLE.tr} - ${game.platform}`,
      message: game.title || game.url
    }, () => { void chrome.runtime.lastError; });
  }
}

function openNotifiedGame(url) {
  chrome.notifications.clear(url);
  if (/^https:\/\//.test(url)) chrome.tabs.create({ url });
}

// İzin sonradan verilebildiği için hem başlangıçta hem izin gelince bağlanır
function bindNotifications() {
  if (chrome.notifications && !chrome.notifications.onClicked.hasListener(openNotifiedGame)) {
    chrome.notifications.onClicked.addListener(openNotifiedGame);
  }
}
bindNotifications();
chrome.permissions.onAdded.addListener(bindNotifications);

// ---------- Epic ----------

const toTimestamp = (value) => {
  const ts = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(ts) ? ts : null;
};

// Promosyon listesinden ücretsiz (%0 ödenen) olanlar
const epicFreeOffers = (groups) => (groups || [])
  .flatMap(group => group?.promotionalOffers || [])
  .filter(o => (o?.discountSetting?.discountPercentage ?? 0) === 0);

function parseEpicGame(game) {
  const title = game.title || '';

  // 1. DOĞRU RESMİ BULMA (Dikey resim öncelikli)
  const images = game.keyImages || [];
  const imgTypes = ['OfferImageTall', 'Thumbnail', 'OfferImageWide', 'DieselStoreFrontWide', 'VaultClosed'];
  const imgUrl = imgTypes.map(type => images.find(i => i.type === type)?.url).find(Boolean) || images[0]?.url || '';

  // 2. DOĞRU OYUN LİNKİNİ (SLUG) BULMA
  const customSlug = game.customAttributes?.find(attr => attr.key === 'com.epicgames.app.productSlug')?.value || null;
  // offerMappings önce: eklentilerde catalogNs ana oyunun sayfasını gösterir
  const slug = game.offerMappings?.[0]?.pageSlug || game.catalogNs?.mappings?.[0]?.pageSlug || game.productSlug || customSlug || game.urlSlug;
  const isMystery = !slug || slug === '[]' || slug.includes('mysterygame') || title.includes('Mystery Game');
  // Sayfası bilinmeyen oyunlar birbirine karışmasın diye adrese teklif kimliği eklenir
  const url = isMystery
    ? `https://store.epicgames.com/tr/free-games#${game.id}`
    : `https://store.epicgames.com/tr/${game.offerType === 'BUNDLE' ? 'bundles' : 'p'}/${slug.replace('/home', '')}`;

  // Tatil "gizemli oyun" kasası gibi kayıtlarda teklif oyunun kendisi değil, doğrudan alınamayan ortak bir tekliftir.
  // Bunların gerçek teklifi katalogda aranır (epicResolveOffers).
  const isVault = game.offerType === 'OTHERS'
    || (game.categories || []).some(c => c?.path === 'freegames/vaulted')
    || /mystery/i.test(game.urlSlug || '');
  const productSlug = customSlug || game.productSlug || null;

  return {
    // 3. İSİM DÜZELTMESİ
    title: !title || title === '[]' || title.includes('Mystery Game') ? 'Gizemli Oyun (Kasa)' : title,
    url,
    thumbnail: imgUrl,
    platform: 'Epic Games',
    // Toplu ödeme sayfası için (gizemli oyunların gerçek teklifi henüz yok)
    ...(isMystery ? {} : {
      offerId: game.id,
      namespace: game.namespace,
      searchTitle: title,
      productSlug: productSlug && productSlug !== '[]' ? productSlug.replace('/home', '') : null,
      ...(isVault ? { needsResolve: true, promoOfferId: game.id } : {})
    })
  };
}

// Şu an bedava olanlar (games) ve duyurulmuş sıradakiler (upcoming). Çekilemezse null.
async function fetchEpic() {
  try {
    const res = await fetchWithTimeout(EPIC_FREE_GAMES_URL);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const elements = (await res.json()).data?.Catalog?.searchStore?.elements;
    if (!Array.isArray(elements)) throw new Error('beklenmeyen yanıt');

    const now = Date.now();
    const games = [];
    const upcoming = [];
    for (const game of elements) {
      const active = epicFreeOffers(game.promotions?.promotionalOffers)[0];
      if (active && game.price?.totalPrice?.discountPrice === 0) {
        games.push({ ...parseEpicGame(game), endDate: toTimestamp(active.endDate) });
        continue;
      }
      const next = epicFreeOffers(game.promotions?.upcomingPromotionalOffers)
        .map(o => ({ startDate: toTimestamp(o.startDate), endDate: toTimestamp(o.endDate) }))
        .filter(o => o.startDate && (!o.endDate || o.endDate > now))
        .sort((a, b) => a.startDate - b.startDate)[0];
      if (next) {
        const { title, url, thumbnail, platform } = parseEpicGame(game);
        upcoming.push({ title, url, thumbnail, platform, ...next });
      }
    }
    upcoming.sort((a, b) => a.startDate - b.startDate);

    // Bulunamazsa kayıt olduğu gibi kalır; alma sırasında mağaza sayfasının içinden tekrar denenir
    return { games: await epicResolveOffers(games, EPIC_STORE_ORIGIN, EPIC_COUNTRY).catch(() => games), upcoming };
  } catch (error) {
    console.error("Epic Games verisi çekilirken hata oluştu:", error);
    return null;
  }
}

// Gerçek teklifi Epic kataloğunda arar: o ülkede fiyatı 0 olan, kasa teklifi olmayan ve
// sayfa adresi (ya da tam adı) eşleşen tek teklif. Emin olunamazsa kayda dokunulmaz.
// Dışarıdaki hiçbir şeyi kullanmaz: arka planda (base = mağaza adresi) da mağaza sayfasında (base = '') da çalışır.
async function epicResolveOffers(games, base, country) {
  const query = 'query nooxFind($keywords:String,$country:String!,$locale:String){Catalog{searchStore(keywords:$keywords,country:$country,locale:$locale,count:20){elements{title id namespace offerType productSlug urlSlug offerMappings{pageSlug} price(country:$country){totalPrice{discountPrice}}}}}}';
  const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const slugsOf = (e) => [e.productSlug, e.urlSlug, ...(e.offerMappings || []).map(m => m?.pageSlug)].filter(Boolean);
  const out = [];
  for (const game of games) {
    if (!game?.needsResolve || !game.searchTitle) { out.push(game); continue; }
    try {
      const res = await fetch(`${base}/graphql`, {
        method: 'POST',
        credentials: 'include',
        signal: AbortSignal.timeout(15000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables: { keywords: game.searchTitle, country, locale: 'tr' } })
      });
      const elements = res.ok ? ((await res.json())?.data?.Catalog?.searchStore?.elements || []) : [];
      const free = elements.filter(e => e?.id && e.namespace && e.offerType !== 'OTHERS'
        && e.id !== game.promoOfferId && e.price?.totalPrice?.discountPrice === 0);
      const bySlug = game.productSlug ? free.filter(e => slugsOf(e).includes(game.productSlug)) : [];
      const byTitle = free.filter(e => norm(e.title) === norm(game.searchTitle));
      const pickOne = (list) => list.length === 1 ? list[0] : (list.filter(e => e.offerType === 'BASE_GAME').length === 1 ? list.find(e => e.offerType === 'BASE_GAME') : null);
      const pick = pickOne(bySlug) || pickOne(byTitle);
      if (pick) {
        out.push({ ...game, offerId: pick.id, namespace: pick.namespace, needsResolve: false });
        continue;
      }
    } catch (_) {}
    out.push(game);
  }
  return out;
}

// Tek bir Steam uygulamasını okur. "Ücretsiz sahip ol" promosyonu değilse null döner, okunamazsa hata fırlatır.
async function fetchSteamApp(appId) {
  const res = await fetchWithTimeout(`https://store.steampowered.com/api/appdetails?appids=${appId}&l=turkish`);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  // İstek sınırı aşılınca Steam 200 ile "null" döndürebilir
  const entry = (await res.json())?.[appId];
  if (!entry) throw new Error('boş yanıt');
  if (!entry.success) return null;

  const g = entry.data;
  // Ücretsiz lisans paketi + %100 indirim (F2P oyunlar elenir)
  const freeSub = (g.package_groups || []).flatMap(pg => pg.subs || []).find(s => s.is_free_license);
  if (!freeSub || g.price_overview?.discount_percent !== 100) return null;

  // Bitiş tarihi okunamasa da oyun listelenir
  const endDate = await fetchWithTimeout(`https://store.steampowered.com/app/${appId}/?l=turkish`)
    .then(r => r.text()).then(parseSteamEndDateFromHtml).catch(() => null);

  return {
    title: g.name,
    thumbnail: g.header_image,
    url: `https://store.steampowered.com/app/${appId}`,
    endDate,
    platform: 'Steam',
    subId: freeSub.packageid,
    // DLC ise: ana oyun olmadan alınamaz
    ...(g.fullgame?.appid ? { baseAppId: Number(g.fullgame.appid), baseName: g.fullgame.name } : {})
  };
}

async function fetchSteamGames(prevSteam = []) {
  try {
    const res = await fetchWithTimeout(STEAM_SPECIALS_URL, {
      headers: {
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,tr-TR,tr;q=0.8'
      }
    });
    if (!res.ok) return null;
    const html = await res.text();
    // Arama sayfası yerine engel/bakım sayfası geldiyse liste boşaltılmaz
    if (!html.includes('id="search_results')) return null;
    const appIds = [...new Set([...html.matchAll(/data-ds-appid="(\d+)"/g)].map(m => m[1]))].slice(0, 30);

    const freeGames = [];
    let errorCount = 0;
    for (let i = 0; i < appIds.length; i += 5) {
      const batch = await Promise.all(appIds.slice(i, i + 5).map(async (appId) => {
        try {
          return await fetchSteamApp(appId);
        } catch (e) {
          console.warn('[Steam API] appId doğrulama hatası', appId, e);
          errorCount++;
          // Geçici hata yüzünden listedeki oyun kaybolmasın: son bilinen kayıt korunur
          return prevSteam.find(g => g.url === `https://store.steampowered.com/app/${appId}` && isStillActive(g)) || null;
        }
      }));
      freeGames.push(...batch.filter(Boolean));
    }
    if (errorCount > 0 && errorCount === appIds.length) return null;

    // İsim bazlı dedupe
    const seen = new Set();
    const deduped = [];
    for (const it of freeGames) {
      const key = (it.title || '').toLowerCase().replace(/[\s\-–—_:;,.!"'\/\\]+/g, ' ').trim();
      if (!seen.has(key)) { seen.add(key); deduped.push(it); }
    }

    return deduped;
  } catch (err) { console.error('[Steam] fetchSteamGames hata:', err); return null; }
}

function parseSteamEndDateFromHtml(sHtml) {
  if (!sHtml || typeof sHtml !== 'string') return null;

  // Sayfadaki kesin bitiş zamanı (saat dilimi sorunu yok); yoksa görünen metne düş
  const exact = sHtml.match(/free_to_keep_ends(?:&quot;|")\s*:\s*(\d{9,})/);
  if (exact) return Number(exact[1]) * 1000;

  const re = /(\d{1,2})\s+([A-Za-zÇĞİÖŞÜçğıöşü]{3,})\s*@\s*(\d{1,2}):(\d{2})/g;
  let last = null;
  let m;
  while ((m = re.exec(sHtml)) !== null) last = m;
  if (!last) return null;

  const day = Number(last[1]);
  const mon = (last[2] || '').toLowerCase();
  const hour = Number(last[3]);
  const minute = Number(last[4]);

  const months = {
    'oca': 0, 'ocak': 0,
    'şub': 1, 'sub': 1, 'şubat': 1, 'subat': 1,
    'mar': 2, 'mart': 2,
    'nis': 3, 'nisan': 3,
    'may': 4, 'mayıs': 4, 'mayis': 4,
    'haz': 5, 'haziran': 5,
    'tem': 6, 'temmuz': 6,
    'ağu': 7, 'agu': 7, 'ağustos': 7, 'agustos': 7,
    'eyl': 8, 'eylül': 8, 'eylul': 8,
    'eki': 9, 'ekim': 9,
    'kas': 10, 'kasım': 10, 'kasim': 10,
    'ara': 11, 'aralık': 11, 'aralik': 11,
  };

  const mon3 = mon.slice(0, 3);
  const month = months[mon] ?? months[mon3];
  if (month === undefined) return null;

  const now = new Date();
  const year = now.getFullYear();
  let dt = new Date(year, month, day, hour, minute, 0, 0);
  if (dt.getTime() < now.getTime() - 24 * 60 * 60 * 1000) {
    dt = new Date(year + 1, month, day, hour, minute, 0, 0);
  }
  return dt.getTime();
}

function parseTurkishDateToTimestamp(day, monthName, hour, minute) {
  const months = {
    'ocak': 0, 'şubat': 1, 'subat': 1, 'mart': 2, 'nisan': 3, 'mayıs': 4, 'mayis': 4, 'haziran': 5,
    'temmuz': 6, 'ağustos': 7, 'agustos': 7, 'eylül': 8, 'eylul': 8, 'ekim': 9, 'kasım': 10, 'kasim': 10, 'aralık': 11, 'aralik': 11
  };
  const m = months[(monthName || '').toLowerCase()] ?? null;
  if (m === null) return null;

  const now = new Date();
  let year = now.getFullYear();

  const d = Number(day);
  const h = Number(hour);
  const min = Number(minute);
  if (!Number.isFinite(d) || !Number.isFinite(h) || !Number.isFinite(min)) return null;

  let dt = new Date(year, m, d, h, min, 0, 0);
  if (dt.getTime() < now.getTime() - 24 * 60 * 60 * 1000) {
    dt = new Date(year + 1, m, d, h, min, 0, 0);
  }
  return dt.getTime();
}

function extractFabEndDateFromHtml(html) {
  if (!html || typeof html !== 'string') return null;
  
  // Fab'ın kullanabileceği farklı tarih formatları (Örn: "15 Mayıs 18:00", "(15 Mayıs 18:00 TSİ)", "Bitiş: 15 Mayıs 18.00")
  const regexes = [
    /\(\s*(\d{1,2})\s+([A-Za-zÇĞİÖŞÜçğıöşü]+)[^\d]*(\d{1,2})[.:](\d{2})\s*(?:TSİ|UTC|GMT)?\s*\)/i,
    /(\d{1,2})\s+([A-Za-zÇĞİÖŞÜçğıöşü]+)\s+(?:saat|günü|'e kadar)?[^\d]*(\d{1,2})[.:](\d{2})/i,
    /bitiş[^\d]*(\d{1,2})\s+([A-Za-zÇĞİÖŞÜçğıöşü]+)\s+(\d{1,2})[.:](\d{2})/i
  ];

  for (let re of regexes) {
    // İlk eşleşme tarih olmayabilir ("12 öğe 10:30" gibi); geçerli olana kadar devam et
    for (const m of html.matchAll(new RegExp(re.source, 'gi'))) {
      const ts = parseTurkishDateToTimestamp(m[1], m[2], m[3], m[4]);
      if (ts) return ts; // Geçerli bir tarih bulursa hemen döndür
    }
  }
  return null;
}

// Kapak için çok küçük olmayan ilk önizleme
function pickFabThumbnail(listing) {
  const images = listing?.thumbnails?.[0]?.images || [];
  const sized = [...images].sort((a, b) => (a.width || 0) - (b.width || 0));
  return (sized.find(i => i.width >= 320) || sized[sized.length - 1])?.url || null;
}

// Bir listelemenin ücretsiz lisansı: profesyonel ücretsizse o, değilse kişisel
function pickFabFreeLicense(listing) {
  const free = (listing?.licenses || []).filter(l => l.offerId && l.priceTier?.discountedPrice === 0);
  return free.find(l => l.slug === 'professional') || free.find(l => l.slug === 'personal') || free[0] || null;
}

function parseFabLimitedTimeFree(html) {
  const jsonMatch = html.match(/<script[^>]*id="js-json-data-prefetched-data"[^>]*>([\s\S]*?)<\/script>/i);
  if (!jsonMatch) return null;
  const jsonData = JSON.parse(jsonMatch[1]);
  const tiles = jsonData['/i/blades/free_content_blade']?.tiles;
  if (!Array.isArray(tiles)) return null;

  const pageEndDate = extractFabEndDateFromHtml(html);
  const games = [];
  for (const { listing } of tiles) {
    const license = pickFabFreeLicense(listing);
    if (!listing?.uid || !license) continue;

    const ts = new Date(license.priceTier.discountEndDate).getTime();
    games.push({
      title: listing.title || "Fab Ücretsiz İçerik",
      url: `https://www.fab.com/listings/${listing.uid}`,
      thumbnail: pickFabThumbnail(listing),
      endDate: Number.isFinite(ts) ? ts : (pageEndDate || "Sınırlı Süre"),
      platform: 'Fab',
      listingId: listing.uid,
      offerId: license.offerId
    });
  }
  return games;
}

async function fetchFabLimitedTimeFree() {
  try {
    const res = await fetchWithTimeout(FAB_LIMITED_TIME_FREE_URL_TR, {
      headers: {
        'Accept': 'text/html,*/*',
        'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8'
      }
    });
    if (!res.ok) return null;
    return parseFabLimitedTimeFree(await res.text());
  } catch (err) {
    console.error('[Fab] ❌ Fetch Error:', err);
    return null;
  }
}

// ---------- Kütüphane kontrolü ----------

// Her mağaza kendi oturumunla sorgulanır. Giriş yoksa veya sorgu başarısızsa o mağaza atlanır (hiçbir şey işaretlenmez).
async function findOwnedSteam(games) {
  if (games.length === 0) return [];
  const res = await fetchWithTimeout(`https://store.steampowered.com/dynamicstore/userdata/?t=${Date.now()}`, { credentials: 'include' });
  if (!res.ok) return [];
  const data = await res.json();
  const packages = new Set(data.rgOwnedPackages || []);
  const apps = new Set(data.rgOwnedApps || []);
  return games.filter((g) => {
    const appId = Number(g.url.match(/\/app\/(\d+)/)?.[1]);
    return packages.has(g.subId) || apps.has(appId);
  });
}

async function findOwnedFab(games) {
  const owned = [];
  for (const game of games.filter(g => g.listingId)) {
    const res = await fetchWithTimeout(`https://www.fab.com/i/users/me/listings-states/${game.listingId}`, { credentials: 'include' });
    if (res.ok && (await res.json()).acquired === true) owned.push(game);
  }
  return owned;
}

const EPIC_OWNERSHIP_QUERY = 'query getEntitledOfferItems($namespace:String!,$offerId:String!){Launcher{entitledOfferItems(namespace:$namespace,offerId:$offerId){entitledToAllItemsInOffer entitledToAnyItemInOffer}}}';

async function findOwnedEpic(games) {
  const owned = [];
  for (const game of games.filter(g => g.offerId && g.namespace)) {
    const res = await fetchWithTimeout('https://store.epicgames.com/graphql', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: EPIC_OWNERSHIP_QUERY, variables: { namespace: game.namespace, offerId: game.offerId } })
    });
    if (!res.ok) continue;
    const items = (await res.json()).data?.Launcher?.entitledOfferItems;
    if (items?.entitledToAllItemsInOffer && items?.entitledToAnyItemInOffer) owned.push(game);
  }
  return owned;
}

// Kütüphanede olanları işaretler. Aynı anda tek kontrol çalışır.
let ownedSyncPromise = null;
function syncOwned() {
  if (!ownedSyncPromise) ownedSyncPromise = runOwnedSync().finally(() => { ownedSyncPromise = null; });
  return ownedSyncPromise;
}

async function runOwnedSync() {
  const data = await chrome.storage.local.get(['games', 'claimedGames']);
  const unclaimed = (list) => (list || []).filter(g => g?.url && isStillActive(g) && !data.claimedGames?.[g.url]);

  const results = await Promise.allSettled([
    findOwnedEpic(unclaimed(data.games?.epic)),
    findOwnedSteam(unclaimed(data.games?.steam)),
    findOwnedFab(unclaimed(data.games?.fab))
  ]);
  const owned = results.flatMap(r => r.status === 'fulfilled' ? r.value : []);
  results.filter(r => r.status === 'rejected').forEach(r => console.warn('[Kütüphane] Kontrol başarısız:', r.reason));
  if (owned.length === 0) return 0;

  // Kontrol sürerken değişmiş olabilir, en güncel kayda eklenir
  const fresh = await chrome.storage.local.get(['claimedGames', 'claimNotes']);
  const merged = { ...(fresh.claimedGames || {}) };
  const notes = { ...(fresh.claimNotes || {}) };
  owned.forEach((g) => { merged[g.url] = merged[g.url] || Date.now(); delete notes[g.url]; });
  await chrome.storage.local.set({ claimedGames: merged, claimNotes: notes });
  return owned.length;
}

// ---------- Kategori bazlı toplu alma ----------

// Mağaza sayfası içinde çalışır (arka planda değil): site kendi isteği gibi görür.
// executeScript ile enjekte edildiği için dışarıdaki hiçbir değişkene erişemez.
async function steamClaimInPage(items) {
  if (location.pathname.startsWith('/login')) return { reason: 'login' };
  const sessionid = document.cookie.match(/(?:^|;\s*)sessionid=([^;]+)/)?.[1];
  if (!sessionid) return { reason: 'login' };

  const readOwned = async () => {
    const res = await fetch(`/dynamicstore/userdata/?t=${Date.now()}`);
    if (!res.ok) throw new Error('userdata ' + res.status);
    const data = await res.json();
    return { packages: new Set(data.rgOwnedPackages || []), apps: new Set(data.rgOwnedApps || []) };
  };
  const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  const before = await readOwned();
  const already = items.filter(i => before.packages.has(i.subId));
  const todo = items.filter(i => !before.packages.has(i.subId));

  for (const item of todo) {
    const body = new FormData();
    body.append('action', 'add_to_cart');
    body.append('sessionid', sessionid);
    body.append('subid', String(item.subId));
    await fetch('/freelicense/addfreelicense/', { method: 'POST', body }).catch(() => {});
    await wait(1000);
  }

  // Yanıta değil, hesabın gerçekten sahip olduğu paketlere bakılır
  const after = todo.length ? await readOwned() : before;
  const missing = todo.filter(i => !after.packages.has(i.subId));
  // Eklenemeyen DLC'nin ana oyunu hesapta yoksa neden budur
  const blocked = missing.filter(i => i.baseAppId && !after.apps.has(i.baseAppId));
  return {
    claimed: todo.filter(i => after.packages.has(i.subId)).map(i => i.url),
    already: already.map(i => i.url),
    needsBase: blocked.map(i => ({ url: i.url, title: i.title, baseName: i.baseName })),
    failed: missing.filter(i => !blocked.includes(i)).map(i => i.url)
  };
}

// Fab sayfasında çalışır: oturum ve sözleşmeyi kontrol eder, her içeriğin o anki ücretsiz lisansını bulur.
// Kalıcı ücretsizler doğrudan eklenir; süreli indirimle ücretsiz olanlar Epic ödeme sayfasına bırakılır.
async function fabPrepareInPage(items) {
  const meRes = await fetch('/i/users/me');
  if (!meRes.ok) return { reason: 'blocked' };
  const me = await meRes.json();
  if (me.isAnonymous) return { reason: 'login' };
  // Fab sözleşmesi onaylanmadıysa kullanıcı adına onaylanmaz.
  // Değer metin olarak gelir ("not_accepted" gibi); açıkça onaylı görünmüyorsa durulur.
  const tos = me.hasAcceptedBuyerTos;
  const tosAccepted = tos === true || (typeof tos === 'string' && /^accepted/i.test(tos));
  if (!tosAccepted) return { reason: 'terms' };

  const readCsrf = () => document.cookie.match(/(?:^|;\s*)fab_csrftoken=([^;]+)/)?.[1];
  const isAcquired = async (id) => {
    const res = await fetch(`/i/users/me/listings-states/${id}`);
    return res.ok && (await res.json()).acquired === true;
  };

  const result = { claimed: [], already: [], failed: [], checkout: [] };
  for (const item of items) {
    try {
      if (await isAcquired(item.listingId)) { result.already.push(item.url); continue; }

      // Lisanslar o an yeniden okunur: profesyonel ücretsizse o, değilse kişisel
      const listing = await (await fetch(`/i/listings/${item.listingId}`)).json();
      const free = (listing.licenses || []).filter(l => l.offerId && l.priceTier?.discountedPrice === 0);
      const license = free.find(l => l.slug === 'professional') || free.find(l => l.slug === 'personal') || free[0];
      if (!license) { result.failed.push(item.url); continue; }

      if (listing.isFree === true) {
        if (!readCsrf()) await fetch('/i/csrf').catch(() => {});
        const body = new FormData();
        body.append('offer_id', license.offerId);
        await fetch(`/i/listings/${item.listingId}/add-to-library`, {
          method: 'POST',
          headers: { 'X-CsrfToken': readCsrf() || '', 'X-Requested-With': 'XMLHttpRequest' },
          body
        });
        (await isAcquired(item.listingId) ? result.claimed : result.failed).push(item.url);
      } else {
        result.checkout.push({ url: item.url, listingId: item.listingId, offerId: license.offerId });
      }
    } catch (_) {
      result.failed.push(item.url);
    }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  return result;
}

// Epic ödeme sayfasında çalışır (Epic mağazası /purchase ya da /checkout, veya Fab'ın içindeki aynı ödeme sayfası).
// Yalnızca sayfa ücretsiz olduğunu birden çok yönden doğrularsa "Kütüphaneye ekle"ye basar.
// Her adım tek bir işarete bağlı değildir: Epic bir metni ya da yapıyı değiştirirse diğer işaretler devreye girer,
// hiçbiri doğrulamazsa hiçbir şeye basılmaz ve nerede durduğu (diag) geri döner.
// Sonuç ekrandaki yazıdan değil, önce ödeme sunucusunun yanıtından ve Epic'teki sahiplik bilgisinden okunur.
// Güvenlik doğrulaması (captcha) çıkarsa çözülmez: kullanıcıya bırakılır.
async function epicClaimInPage(expectedOfferIds, opts) {
  const { readyMs = 20000, doneMs = 30000, stepMs = 300, resumeOnly = false, offers = null } = opts || {};
  const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  const diag = { path: location.pathname + location.hash, step: 'start' };
  const done = (result) => ({ ...result, diag });
  const root = () => document.getElementById('purchase-app');
  const messages = () => window.i18n?.messageProperties || null;

  // Ödeme sunucusunun sipariş yanıtları dinlenir: sonuç ekranda yazmasa da hata kodu buradan okunur
  if (!window.__nooxNet) {
    const net = window.__nooxNet = [];
    const keep = (url, status, body) => {
      if (/order/i.test(String(url))) net.push({ status, body: String(body || '').slice(0, 2000) });
    };
    const xhrOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.addEventListener('loadend', () => {
        let body = '';
        try { body = this.responseType === '' || this.responseType === 'text' ? this.responseText : JSON.stringify(this.response); } catch (_) {}
        keep(url, this.status, body);
      });
      return xhrOpen.apply(this, arguments);
    };
    const pageFetch = window.fetch;
    window.fetch = async function (...args) {
      const res = await pageFetch.apply(this, args);
      try {
        const url = String(args[0]?.url || args[0]);
        if (/order/i.test(url)) keep(url, res.status, await res.clone().text());
      } catch (_) {}
      return res;
    };
  }

  const readServer = () => {
    const last = window.__nooxNet[window.__nooxNet.length - 1];
    if (!last) return null;
    if (last.status >= 200 && last.status < 300) return { ok: true };
    let code = '';
    try { code = JSON.parse(last.body)?.errorCode || ''; } catch (_) {}
    code = code || `http_${last.status}`;
    diag.errorCode = code;
    if (/already_owned|purchase_limit_error/.test(code)) return { status: 'already' };
    if (/throttled|captcha\.decline/.test(code)) return { reason: 'limit' };
    if (/captcha/.test(code)) return null; // doğrulama isteniyor: aşağıda captcha olarak yakalanır
    if (/invalid_offer|code_redemption/.test(code)) return { reason: 'wrongOffer' };
    return { reason: 'failed' };
  };

  // Epic'e "bu teklif hesabımda mı" diye sorar. Fab sayfasında (veya teklif bilgisi yoksa) null döner.
  const ownedNow = async () => {
    if (!offers?.length || location.hostname !== 'store.epicgames.com') return null;
    const query = 'query nooxOwned($namespace:String!,$offerId:String!){Launcher{entitledOfferItems(namespace:$namespace,offerId:$offerId){entitledToAllItemsInOffer entitledToAnyItemInOffer}}}';
    try {
      return await Promise.all(offers.map(async (o) => {
        const res = await fetch('/graphql', {
          method: 'POST',
          signal: AbortSignal.timeout(10000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, variables: { namespace: o.namespace, offerId: o.offerId } })
        });
        const e = (await res.json())?.data?.Launcher?.entitledOfferItems;
        return !!(e?.entitledToAllItemsInOffer && e?.entitledToAnyItemInOffer);
      }));
    } catch (_) {
      return null;
    }
  };

  // true yerine düğme döner: tıklanabilir. string: durma nedeni. null: sayfa henüz hazır değil.
  const checkFree = () => {
    const data = window.__epic_web_purchase_dataPreload;
    const onEpic = location.hostname === 'store.epicgames.com' && /^\/(purchase|checkout)/.test(location.pathname);
    const onFab = location.hostname === 'www.fab.com' && location.pathname.startsWith('/payment/web/purchase');
    if (!onEpic && !onFab) return 'unsafe';
    if (!data) { diag.step = 'preload'; return null; }
    if (!data.identityId) return 'login';

    // 1) Sayfadaki ürünler tam olarak bizim istediklerimiz mi (değilse başka yoldan denenir, basılmaz)
    const ids = (data.lineOffers || []).map(o => o.offerId);
    if (ids.length !== expectedOfferIds.length || !expectedOfferIds.every(id => ids.includes(id))) {
      diag.step = 'offers';
      return 'nopage';
    }

    const app = root();
    if (!app) { diag.step = 'app'; return null; }
    const m = messages() || {};
    const buttons = [...app.querySelectorAll('button')]
      .filter(b => !b.closest('[id^="talon_"]'))
      .map(b => ({ node: b, text: b.textContent.trim() }));

    // 2) Ödeme düğmesi varsa kesinlikle dokunma
    const paidLabels = ['pay.now', 'subscribe.now', 'extend.subscription', 'add.funds'].map(k => m[k]).filter(Boolean);
    if (buttons.some(b => paidLabels.includes(b.text))) return 'unsafe';

    // 3) Görünen tüm fiyatlar sıfır olmalı. Fiyat sembolle (₺) ya da para birimi koduyla (TRY 0.00) yazılabilir.
    const symbol = (data.currencies || []).find(c => c.code === data.currency)?.symbol;
    const marks = [symbol, data.currency].filter(Boolean);
    if (marks.length === 0) return 'unsafe';
    const prices = [...app.querySelectorAll('*')]
      .filter(n => n.children.length === 0 && marks.some(k => n.textContent.includes(k)) && /\d/.test(n.textContent))
      .map(n => n.textContent);
    if (prices.some(p => /[1-9]/.test(p))) return 'unsafe';
    diag.prices = prices.length;
    if (prices.length === 0) { diag.step = 'price'; return null; }

    // 4) "Bu ücretsizdir" işareti: Epic'in kendi metni ya da ücretsiz ödeme ekranının adresi
    const freeText = m['free.checkout.desc'];
    const freeShown = (!!freeText && app.innerText.includes(freeText)) || /free/i.test(location.hash);
    const enabled = buttons.filter(b => !b.node.disabled && b.node.getClientRects().length > 0);
    diag.step = 'button';
    diag.freeShown = freeShown;
    diag.buttons = enabled.length;
    if (!freeShown) return null;

    // 5) Düğme önce Epic'in kendi "Kütüphaneye ekle" metniyle; metin değiştiyse sayfadaki tek düğme olarak bulunur
    const addLabel = m['add.to.library'];
    const byLabel = addLabel ? enabled.filter(b => b.text === addLabel) : [];
    if (byLabel.length === 1) return byLabel[0].node;
    if (byLabel.length === 0 && enabled.length === 1) return enabled[0].node;
    return null;
  };

  const challengeVisible = () => {
    const box = document.querySelector('[id^="talon_container_"]');
    if (box) {
      const style = getComputedStyle(box);
      if (style.visibility === 'visible' && Number(style.opacity) > 0) return true;
    }
    // Doğrulama penceresi doğrudan sayfada da açılabilir
    return [...document.querySelectorAll('iframe')].some((f) => {
      if (!/captcha|challenge/i.test(f.src) || !/challenge/i.test(f.src)) return false;
      const r = f.getBoundingClientRect();
      return r.width > 100 && r.height > 100 && getComputedStyle(f).visibility === 'visible';
    });
  };

  const readOutcome = () => {
    const m = messages() || {};
    const text = document.body.innerText;
    const shows = (keys) => keys.some(k => m[k] && text.includes(m[k]));
    if (shows(['order.confirmed', 'all.yours', 'payment.complete'])) return { status: 'claimed' };
    if (shows(['errors.com.epicgames.ecommerce.orderprocessor.offer_already_owned', 'errors.com.epicgames.ecommerce.orderprocessor.purchase_limit_error'])) return { status: 'already' };
    if (shows(['errors.com.epicgames.common.throttled.orderprocessor.freeorder', 'errors.com.epicgames.purchase.purchase.captcha.decline'])) return { reason: 'limit' };
    return null;
  };

  if (!resumeOnly) {
    let target = null;
    for (let waited = 0; !target; waited += stepMs) {
      const check = checkFree();
      if (typeof check === 'string') return done({ reason: check });
      if (check) target = check;
      else if (waited >= readyMs) return done({ reason: diag.step === 'preload' ? 'nopage' : 'manual' });
      else await sleep(stepMs);
    }
    window.__nooxNet.length = 0;
    diag.step = 'clicked';
    target.click();
  }

  let lastOwnedCheck = -Infinity;
  for (let waited = 0; waited < doneMs; waited += stepMs) {
    const server = readServer();
    if (server && !server.ok) return done({ ...server, owned: await ownedNow() });
    const text = readOutcome();
    if (text) return done({ ...text, owned: await ownedNow() });
    // Sunucu siparişi kabul ettiyse: Epic'e sorulabiliyorsa sahiplikle doğrulanır, sorulamıyorsa (Fab) kabul sayılır
    if (server?.ok && !offers?.length) return done({ status: 'claimed' });
    if (waited - lastOwnedCheck >= 2000 || (server?.ok && waited - lastOwnedCheck >= 600)) {
      lastOwnedCheck = waited;
      const owned = await ownedNow();
      if (owned && owned.every(Boolean)) return done({ status: 'claimed', owned });
    }
    if (!resumeOnly && challengeVisible()) return done({ reason: 'captcha' });
    await sleep(stepMs);
  }
  const owned = await ownedNow();
  if (owned && owned.every(Boolean)) return done({ status: 'claimed', owned });
  return done({ reason: resumeOnly ? 'captcha' : 'manual', owned });
}

// Mağazanın yeni ödeme akışı: Epic'in kendi "Al" düğmesinin yaptığı gibi bir ödeme oturumu açar ve adresini döndürür.
// Eski /purchase adresi çalışmazsa yedek yol olarak kullanılır. Sipariş vermez, yalnızca ödeme sayfasını hazırlar.
async function epicCreateCheckoutInPage(offers) {
  if (location.hostname !== 'store.epicgames.com') return { reason: 'unsafe' };
  const csrf = decodeURIComponent(document.cookie.match(/(?:^|;\s*)egs-csrf=([^;]+)/)?.[1] || '');
  if (!csrf) return { reason: 'login', detail: 'csrf' };
  try {
    const res = await fetch('/proxy/api/purchase/session', {
      method: 'POST',
      signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({
        lineOffers: offers.map(o => ({ sandboxId: o.namespace, offerId: o.offerId, quantity: 1 })),
        locale: 'tr'
      })
    });
    if (res.status === 401) return { reason: 'login', detail: 'session_401' };
    if (!res.ok) return { reason: 'manual', detail: `session_${res.status}` };
    const data = await res.json();
    const url = data?.checkoutUrl ? new URL(data.checkoutUrl, location.origin) : null;
    // Yalnızca Epic mağazasının kendi ödeme sayfasına gidilir
    if (!url || url.origin !== location.origin) return { reason: 'manual', detail: 'session_url' };
    return { url: url.href };
  } catch (_) {
    return { reason: 'manual', detail: 'session_error' };
  }
}

// Ödeme sayfasında epicClaimInPage'i çalıştırır. Güvenlik doğrulaması çıkarsa sekme öne gelir, kullanıcı 3 dakika beklenir.
async function runCheckoutInTab(tabId, ids, extra = {}) {
  const runInPage = async (opts) => {
    // Sayfanın kendi verisini okumak için sayfa dünyasında çalışır
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN', func: epicClaimInPage, args: [ids, { ...extra, ...opts }]
    });
    return injected?.result || { reason: 'manual' };
  };
  try {
    const result = await runInPage({});
    if (result.reason !== 'captcha') return result;
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    return await runInPage({ resumeOnly: true, doneMs: 180000 });
  } catch (err) {
    console.error('[Alma] Ödeme sayfası hatası:', err);
    return { reason: 'manual', diag: { step: 'inject', error: String(err?.message || err) } };
  }
}

const epicLegacyCheckoutUrl = (offers) => `${EPIC_PURCHASE_URL}?${offers.map(g => `offers=1-${g.namespace}-${g.offerId}`).join('&')}`;

async function navigateTab(tabId, url) {
  await chrome.tabs.update(tabId, { url });
  await new Promise(resolve => setTimeout(resolve, 500));
  await waitForTabLoad(tabId);
}

async function execInTab(tabId, func, args) {
  try {
    const [injected] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args });
    return injected?.result;
  } catch (err) {
    console.warn('[Alma] Sayfa içi işlem hatası:', err);
    return undefined;
  }
}

// Bir ödeme denemesi: önce eski /purchase adresi, sayfa açılmazsa mağazanın yeni oturum akışı
async function epicCheckout(tabId, offers) {
  const lite = offers.map(o => ({ offerId: o.offerId, namespace: o.namespace }));
  const ids = lite.map(o => o.offerId);
  await navigateTab(tabId, epicLegacyCheckoutUrl(lite));
  let result = await runCheckoutInTab(tabId, ids, { offers: lite });
  if (result.reason !== 'nopage') return { ...result, route: 'purchase' };

  // Sekme hâlâ Epic mağazasında: oturum oradan açılır
  const session = await execInTab(tabId, epicCreateCheckoutInPage, [lite]);
  if (!session?.url) return { reason: session?.reason || 'manual', diag: { ...result.diag, session: session?.detail }, route: 'session' };
  await navigateTab(tabId, session.url);
  result = await runCheckoutInTab(tabId, ids, { offers: lite });
  return { ...result, reason: result.reason === 'nopage' ? 'manual' : result.reason, route: 'session' };
}

async function claimEpic(pending) {
  // Listedeki bilgi eski olabilir: Epic'e o an yeniden sorulur, ücretsiz olmayan elenir
  const fresh = await fetchEpic();
  if (fresh === null) return { reason: 'blocked' };
  const freshByUrl = new Map(fresh.games.filter(g => g?.url).map(g => [g.url, g]));
  let offers = pending.map(g => freshByUrl.get(g.url)).filter(g => g?.offerId && g.namespace);
  if (offers.length === 0) return { reason: 'nothing' };

  const tab = await chrome.tabs.create({ url: `${EPIC_STORE_ORIGIN}/tr/free-games`, active: false });
  await waitForTabLoad(tab.id);

  // Arka planda gerçek teklifi bulunamayanlar mağaza sayfasının içinden tekrar aranır
  if (offers.some(o => o.needsResolve)) {
    offers = (await execInTab(tab.id, epicResolveOffers, [offers, '', EPIC_COUNTRY])) || offers;
  }

  let result = await epicCheckout(tab.id, offers);

  // Epic teklifi doğrudan vermiyorsa (ör. kasa teklifi) gerçek teklif katalogda aranıp bir kez daha denenir
  if (result.reason === 'wrongOffer') {
    const retry = (await execInTab(tab.id, epicResolveOffers, [
      offers.map(o => ({ ...o, needsResolve: true, promoOfferId: o.offerId })), '', EPIC_COUNTRY
    ])) || [];
    if (retry.length === offers.length && retry.some((o, i) => o.offerId !== offers[i].offerId)) {
      offers = retry;
      result = await epicCheckout(tab.id, offers);
    }
  }

  // Ne olduğu her seferinde kaydedilir: Epic bir şeyi değiştirirse nerede takıldığı buradan görülür
  const record = { time: Date.now(), route: result.route, reason: result.reason || null, status: result.status || null, diag: result.diag || null };
  await chrome.storage.local.set({ epicLastClaim: record });
  if (result.reason) console.warn('[Alma] Epic tamamlanamadı:', record);

  const urls = offers.map(g => g.url);
  let owned = Array.isArray(result.owned) && result.owned.length === offers.length ? result.owned : null;
  // Sayfa sonucu bildiremeden değiştiyse (ör. doğrulamadan sonra yönlendirme) Epic'e arka plandan sorulur
  if (!owned && result.reason) {
    const ownedGames = await findOwnedEpic(offers).catch(() => []);
    if (ownedGames.length > 0) owned = offers.map(o => ownedGames.includes(o));
  }

  // Sahiplik biliniyorsa hangi ürünün eklendiği ona göre yazılır
  if (owned && owned.some(Boolean)) {
    const got = urls.filter((_, i) => owned[i]);
    const failed = urls.filter((_, i) => !owned[i]);
    if (failed.length === 0) await chrome.tabs.remove(tab.id).catch(() => {});
    else await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    return result.status === 'already' ? { claimed: [], already: got, failed } : { claimed: got, already: [], failed };
  }

  if (result.reason) {
    // Teklif hâlâ alınamıyorsa kullanıcı oyunun kendi sayfasından "Al"a basabilsin
    if (result.reason === 'wrongOffer' && !urls[0].includes('#')) await chrome.tabs.update(tab.id, { url: urls[0] }).catch(() => {});
    await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    const detail = result.diag?.errorCode || result.diag?.session || (result.reason === 'manual' ? result.diag?.step : null);
    return { reason: result.reason === 'failed' ? 'manual' : result.reason, detail: detail || undefined };
  }

  await chrome.tabs.remove(tab.id).catch(() => {});
  // Birden çok üründe hangisinin sahip olunduğu bilinemez; yanlış işaretlememek için kullanıcıya bırakılır
  if (result.status === 'already' && offers.length > 1) return { reason: 'manual' };
  return result.status === 'already' ? { claimed: [], already: urls, failed: [] } : { claimed: urls, already: [], failed: [] };
}

// Fab sözleşmesini onaylar. Yalnızca kullanıcı popup'taki onay düğmesine basınca çağrılır.
async function fabAcceptTermsInPage() {
  const meRes = await fetch('/i/users/me');
  if (!meRes.ok) return { reason: 'blocked' };
  const me = await meRes.json();
  if (me.isAnonymous) return { reason: 'login' };
  const accepted = (tos) => tos === true || (typeof tos === 'string' && /^accepted/i.test(tos));
  if (accepted(me.hasAcceptedBuyerTos)) return { ok: true };

  const readCsrf = () => document.cookie.match(/(?:^|;\s*)fab_csrftoken=([^;]+)/)?.[1];
  if (!readCsrf()) await fetch('/i/csrf').catch(() => {});
  const csrf = readCsrf();
  if (!csrf) return { reason: 'blocked' };

  // Onaylanan sürüm, Fab'ın o an gösterdiği sözleşmenin sürümüdür
  const eulaRes = await fetch('/i/eula/fab_eula');
  const version = eulaRes.ok ? (await eulaRes.json()).version : null;
  if (version === null || version === undefined) return { reason: 'blocked' };

  const body = new FormData();
  body.append('version', String(version));
  await fetch('/i/eula/fab_eula/accept', {
    method: 'POST',
    headers: { 'X-CsrfToken': csrf, 'X-Requested-With': 'XMLHttpRequest' },
    body
  });

  const after = await (await fetch('/i/users/me')).json();
  return accepted(after.hasAcceptedBuyerTos) ? { ok: true } : { reason: 'blocked' };
}

function waitForTabLoad(tabId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const timer = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then(t => { if (t.status === 'complete') done(); }).catch(done);
  });
}

// Arka plan sekmesinde işlemi yapar. Kullanıcı gereken bir durumda (giriş, sözleşme) sekme öne gelir ve açık kalır.
async function claimInTab(url, func, items) {
  const tab = await chrome.tabs.create({ url, active: false });
  await waitForTabLoad(tab.id);

  let result;
  try {
    const [injected] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args: [items] });
    result = injected?.result || { reason: 'blocked' };
  } catch (err) {
    console.error('[Alma] Sayfa içi işlem hatası:', err);
    result = { reason: 'blocked' };
  }

  // Sözleşme popup'tan onaylanır, sekmeyi açık bırakmaya gerek yok
  if (result.reason && result.reason !== 'terms') await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  else await chrome.tabs.remove(tab.id).catch(() => {});
  return result;
}

// Fab'daki tüm içerikler aynı Epic ad alanındadır (Unreal Marketplace)
const FAB_OFFER_NAMESPACE = '89efe5924d3d467c839449ab6ab52e7f';

function fabCheckoutUrl(offerId) {
  return 'https://www.fab.com/payment/web/purchase?' + new URLSearchParams({
    offers: `1-${FAB_OFFER_NAMESPACE}-${offerId}--`,
    merchantGroup: 'UE_MKT',
    salesChannel: 'Windows-Store-FabWeb',
    lang: 'tr',
    highlightColor: '26bbff',
    showNavigation: 'false'
  });
}

async function claimFab(pending) {
  const items = pending.filter(g => g.listingId).map(g => ({ url: g.url, listingId: g.listingId }));
  if (items.length === 0) return { reason: 'nothing' };

  const tab = await chrome.tabs.create({ url: FAB_LIMITED_TIME_FREE_URL_TR, active: false });
  await waitForTabLoad(tab.id);
  const keepTab = async (reason) => {
    // Sözleşme popup'tan onaylanır; diğer durumlarda kullanıcı sekmede bakabilsin
    if (reason === 'terms') await chrome.tabs.remove(tab.id).catch(() => {});
    else await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    return { reason };
  };

  let prep;
  try {
    const [injected] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: fabPrepareInPage, args: [items] });
    prep = injected?.result || { reason: 'blocked' };
  } catch (err) {
    console.error('[Alma] Fab hazırlık hatası:', err);
    prep = { reason: 'blocked' };
  }
  if (prep.reason) return keepTab(prep.reason);

  const result = { claimed: prep.claimed, already: prep.already, failed: prep.failed };
  for (const [index, item] of prep.checkout.entries()) {
    await chrome.tabs.update(tab.id, { url: fabCheckoutUrl(item.offerId) });
    await new Promise(resolve => setTimeout(resolve, 500));
    await waitForTabLoad(tab.id);
    const outcome = await runCheckoutInTab(tab.id, [item.offerId]);

    // Ödeme sayfasının sonuç metnine güvenmek yerine Fab'a sorulur. Sipariş kabul edildiyse kaydın Fab'a
    // yansıması birkaç saniye sürebilir, o yüzden birkaç kez bakılır.
    const owned = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async (id, tries) => {
        if (location.hostname !== 'www.fab.com') return false;
        for (let i = 0; i < tries; i++) {
          if (i > 0) await new Promise(resolve => setTimeout(resolve, 1500));
          const res = await fetch(`/i/users/me/listings-states/${id}`);
          if (res.ok && (await res.json()).acquired === true) return true;
        }
        return false;
      },
      args: [item.listingId, outcome.status ? 5 : 1]
    }).then(([r]) => r?.result === true).catch(() => false);
    if (owned) { (outcome.status === 'already' ? result.already : result.claimed).push(item.url); continue; }
    // Kullanıcı gereken durumda (giriş, doğrulama, güvenlik) kalanlar denenmez, sekme açık kalır
    if (['login', 'captcha', 'unsafe', 'limit'].includes(outcome.reason)) {
      await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
      const remaining = prep.checkout.slice(index).map(i => i.url);
      return result.claimed.length + result.already.length > 0
        ? { ...result, failed: [...result.failed, ...remaining], detail: outcome.reason }
        : { reason: outcome.reason };
    }
    result.failed.push(item.url);
  }

  if (result.failed.length > 0) await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  else await chrome.tabs.remove(tab.id).catch(() => {});
  return result;
}

// Aynı mağaza için aynı anda tek alma işlemi: popup kapanıp açılırsa yeni işlem başlamaz, sürene bağlanılır.
// Sonuç, popup kapalıyken biterse sonraki açılışta gösterilmek üzere saklanır.
const claimJobs = new Map();
function claimPlatform(platform) {
  if (!claimJobs.has(platform)) {
    const job = withKeepAlive(() => runClaimJob(platform))
      .catch((err) => {
        console.error('[Alma] Hata:', err);
        return { reason: 'blocked' };
      })
      .then(async (result) => {
        await chrome.storage.session.set({ [`claimResult_${platform}`]: { result, time: Date.now() } });
        return result;
      })
      .finally(() => claimJobs.delete(platform));
    claimJobs.set(platform, job);
  }
  return claimJobs.get(platform);
}

async function runClaimJob(platform) {
  // Kütüphanede olanlar önce işaretlenir, böylece alınacaklara girmez
  await syncOwned();

  const data = await chrome.storage.local.get(['games', 'claimedGames']);
  const claimedGames = data.claimedGames || {};
  const pending = (data.games?.[platform] || []).filter(g => isStillActive(g) && !claimedGames[g.url]);

  let result;
  if (platform === 'epic') {
    result = await claimEpic(pending);
  } else if (platform === 'steam') {
    const items = pending.filter(g => g.subId).map(g => ({ url: g.url, subId: g.subId, title: g.title, baseAppId: g.baseAppId, baseName: g.baseName }));
    if (items.length === 0) return { reason: 'nothing' };
    result = await claimInTab(STEAM_LICENSES_URL, steamClaimInPage, items);
  } else if (platform === 'fab') {
    result = await claimFab(pending);
  } else {
    return { reason: 'nothing' };
  }

  // Popup kapanmış olsa bile sonuç kaybolmasın
  const owned = [...(result.claimed || []), ...(result.already || [])];
  const needsBase = result.needsBase || [];
  if (owned.length > 0 || needsBase.length > 0) {
    const fresh = await chrome.storage.local.get(['claimedGames', 'claimNotes']);
    const merged = { ...(fresh.claimedGames || {}) };
    const notes = { ...(fresh.claimNotes || {}) };
    owned.forEach(url => { merged[url] = merged[url] || Date.now(); delete notes[url]; });
    // Tekrar tekrar denenmesin diye işaretlenir, neden kartta yazar
    needsBase.forEach(({ url, baseName }) => { merged[url] = merged[url] || Date.now(); notes[url] = { baseName: baseName || '' }; });
    await chrome.storage.local.set({ claimedGames: merged, claimNotes: notes });
  }
  return result;
}

// Discord, boşluk gibi kaçışsız karakter içeren görsel adresinde tüm mesajı reddeder
function safeImageUrl(url) {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.href : null;
  } catch (_) {
    return null;
  }
}

// Discord'a tek POST; 429 (rate limit) gelirse bir kez bekleyip tekrar dener. Başarılıysa true döner.
async function postToDiscord(webhookUrl, payload) {
    for (let attempt = 0; attempt < 2; attempt++) {
        const res = await fetchWithTimeout(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        if (res.status === 429 && attempt === 0) {
            let waitMs = 1500;
            try {
                const j = await res.json();
                if (j.retry_after) waitMs = Math.ceil(j.retry_after * 1000) + 200;
            } catch (_) {}
            await new Promise(resolve => setTimeout(resolve, Math.min(waitMs, 10000)));
            continue;
        }
        if (!res.ok) {
            console.error("Discord Webhook HTTP hatası:", res.status);
            return false;
        }
        return true;
    }
    return false;
}

// DİSCORD WEBHOOK: Platformlara Göre Gruplayarak Şık Mesaj Gönderir
// Gönderilemeyen oyunların listesini döner (boş liste = hepsi gitti)
async function sendToDiscord(webhookUrl, games) {
    if (!webhookUrl || !games || games.length === 0) return games || [];

    // Oyunları platformlarına göre ayır
    const platforms = {
        'Epic Games': games.filter(g => g.platform && g.platform.includes('Epic')),
        'Steam': games.filter(g => g.platform && g.platform.includes('Steam')),
        'Fab (Unreal Engine)': games.filter(g => g.platform && g.platform.includes('Fab'))
    };

    const failed = [];

    for (const [platformName, platformGames] of Object.entries(platforms)) {
        if (platformGames.length === 0) continue;

        let embedColor = 55648; 
        let platformEmoji = "🎮"; 

        if (platformName === 'Steam') { embedColor = 1752220; platformEmoji = "🕹️"; }
        if (platformName === 'Epic Games') { embedColor = 0; platformEmoji = "🛒"; }
        if (platformName === 'Fab (Unreal Engine)') { embedColor = 3447003; platformEmoji = "🎨"; }

        const embeds = platformGames.map(game => {
            // Buton alternatifi çok şık bir link
            let desc = `> **[ ✨ BURAYA TIKLAYARAK SAYFAYA GİT ](${game.url})**`;
            
            // Eğer bitiş tarihi milisaniye cinsinden bir sayıysa (Gerçek tarihse) Discord canlı sayacını ekle
            if (game.endDate && typeof game.endDate === 'number') {
                const unixSeconds = Math.floor(game.endDate / 1000);
                desc += `\n> ⏳ **Bitiş:** <t:${unixSeconds}:R>`; // Discord'un canlı sayan Markdown formatı
            } 
            // Sayı değil de "Sınırlı Süre" gibi bir metinse düz yaz
            else if (game.endDate && typeof game.endDate === 'string') {
                desc += `\n> ⏳ **Bitiş:** ${game.endDate}`;
            }

            const image = safeImageUrl(game.thumbnail);
            return {
                title: `${platformEmoji} ${game.title}`.slice(0, 256),
                url: game.url,
                description: desc,
                color: embedColor,
                // Boş image.url Discord'un tüm isteği 400 ile reddetmesine yol açar; sadece varsa ekle
                ...(image ? { image: { url: image } } : {}),
                footer: { text: "NooXGFree Otomasyonu" }
            };
        });

        // Discord mesaj başına en fazla 10 embed kabul eder → parçalara böl
        for (let i = 0; i < embeds.length; i += 10) {
            try {
                const ok = await postToDiscord(webhookUrl, {
                    content: i === 0 ? `### 🚨 Yeni **${platformName}** Fırsatları!` : undefined,
                    embeds: embeds.slice(i, i + 10)
                });
                if (!ok) failed.push(...platformGames.slice(i, i + 10));
            } catch (error) {
                console.error("Discord Webhook gönderim hatası:", error);
                failed.push(...platformGames.slice(i, i + 10));
            }
            await new Promise(resolve => setTimeout(resolve, 500));
        }
    }
    return failed;
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'refreshGames') {
    fetchFreeGames().then(sendResponse);
    return true;
  }

  if (request.action === 'syncOwned') {
    syncOwned().then(sendResponse, () => sendResponse(0));
    return true;
  }

  if (request.action === 'acceptFabTerms') {
    claimInTab(FAB_LIMITED_TIME_FREE_URL_TR, fabAcceptTermsInPage, null)
      .then(sendResponse)
      .catch(() => sendResponse({ reason: 'blocked' }));
    return true;
  }

  if (request.action === 'claimPlatform') {
    claimPlatform(request.platform).then(sendResponse, () => sendResponse({ reason: 'blocked' }));
    return true;
  }

  // Popup açılınca sorar: süren alma işlemi var mı
  if (request.action === 'runningClaims') {
    sendResponse([...claimJobs.keys()]);
    return false;
  }
  
  // EKLENEN GERÇEK VERİLİ TEST KISMI
  if (request.action === 'testWebhook') {
    // Eklentinin hafızasındaki o anki GÜNCEL listeyi çekiyoruz
    chrome.storage.local.get(['games'], (data) => {
        // Epic, Steam ve Fab'da bulduğu gerçek oyunları tek bir havuzda birleştir (süresi dolanlar hariç)
        const realGames = allOf(data.games).filter(isStillActive);

        if (realGames.length === 0) {
            // Eğer o an eklentinin listesi tamamen boşsa sahte uyarı at
            realGames.push({
                 platform: 'Epic Games', 
                 title: 'Şu an listede bedava oyun yok ama sistem çalışıyor!', 
                 url: 'https://store.epicgames.com/'
            });
        }

        // Gerçek listeyi Discord'a yolla; sonucu (başarılı/başarısız) popup'a bildir
        sendToDiscord(request.url, realGames)
          .then((failed) => {
            const ok = failed.length === 0;
            console.log("[SİSTEM] Test webhook sonucu:", ok ? "başarılı" : "başarısız");
            sendResponse({ success: ok });
          })
          .catch(() => sendResponse({ success: false }));
    });
    return true; // Asenkron yanıt için
  }
});
