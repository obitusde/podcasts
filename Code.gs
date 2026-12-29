/**
 * Podcast RSS Proxy
 * Version: v3.4 (29.12.2026)
 * ------------------
 * v3.4: Grosse ARD-Sendungen ganz lesen (seitenweise) - Serien darin, die
 *       weiter hinten stehen, werden gefunden.
 * v3.3: ARD-Sendungen direkt bei der ARD Audiothek lesen.
 * v3.2: Podcasts und Serien aus der App hinzufügen und löschen (stehen in
 *       der Tabelle). Einmal "tabelleTesten" ausführen (Schreibzugriff
 *       erlauben), dann neu bereitstellen.
 * v3.1: Zeitgeber für die werbefreien Folgen - einmal die Funktion
 *       "zeitgeberEinrichten" ausführen.
 * v3.0: Nichts, was Geld kostet, läuft mehr ohne "Ja" in der App.
 *       - DLF Audiobeiträge: der Zeitauslöser holt die Beiträge weiter,
 *         aber OHNE KI (vorher zweimal täglich ein Modellaufruf).
 *       - Neu: doPost mode "sammlungki" - die App schickt nach "Ja" die
 *         Titel der Sammlung, die KI meldet Gruppen zum selben Thema.
 * Liefert zu einer beliebigen Podcast-Feed-URL die neueste Episode als JSON.
 * Wird gebraucht, weil die meisten Podcast-Feeds (z.B. srf.ch) keine
 * CORS-Header setzen und daher nicht direkt per fetch() vom Browser aus
 * (GitHub Pages) gelesen werden können.
 *
 * Aufruf:  DEIN_WEBAPP_URL?feed=https://www.srf.ch/feed/podcast/sd/....xml
 *
 * Deployment:
 *   Bereitstellen > Neue Bereitstellung > Typ: Web-App
 *     Ausführen als:  Ich
 *     Zugriff:        Jeder
 *   Die dabei erzeugte /exec-URL im Frontend (index.html) bei PROXY_URL eintragen.
 */

// Cache-Dauer in Sekunden, wie lange ein Feed-Ergebnis zwischengespeichert wird
var CACHE_SECONDS = 600; // 10 Minuten
var MAX_EPISODES = 15;   // wie viele Episoden pro Podcast zum Zurückblättern geladen werden

// --- DLF Audiobeiträge (produktiv) ---
var DLF_AUDIO_FEEDS = [
  { name: 'Informationen am Morgen', url: 'https://www.deutschlandfunk.de/informationen-am-morgen-102.xml' },
  { name: 'Informationen am Mittag', url: 'https://www.deutschlandfunk.de/informationen-am-mittag-102.xml' },
  { name: 'Informationen am Abend', url: 'https://www.deutschlandfunk.de/informationen-am-abend-110.xml' },
  { name: 'Wirtschaft und Gesellschaft', url: 'https://www.deutschlandfunk.de/wirtschaft-und-gesellschaft-104.xml' }
];
var DLF_AUDIO_HOURS_BACK = 20;       // Rückblick pro Trigger-Lauf (Trigger laufen 2x/Tag, ~18h Abstand -> Sicherheitsmarge)
var DLF_AUDIO_MAX_DURATION_SECONDS = 300; // alles über 5 Min. wird verworfen
var DLF_AUDIO_PROP_KEY = 'dlfAudioEpisodes_v1';

// --- Sammlung: KI sortiert dasselbe Thema aus (nur nach "Ja" in der App) ---
var CODE_VERSION = 'v3.4 (29.12.2026)';
var SAMMLUNG_KI_MODEL = 'google/gemini-3.7-flash';
var SAMMLUNG_KI_MAX_BEITRAEGE = 120;   // mehr schickt die App an einem Tag nicht
var SAMMLUNG_KI_MAX_PRO_TAG = 30;      // Schutz: die Web-App ist öffentlich, mehr Aufrufe pro Tag werden abgelehnt

// --- Analyse auf Anfrage (GitHub Actions) ---
// Die Analyse der Podcasts (Transkription + Textmodell) kostet Geld und läuft
// deshalb nur, wenn man in der App "Ja" tippt: Die App ruft ?mode=analyse
// auf, und dieses Skript stösst den Lauf auf GitHub an. Das Token steht in
// den Script Properties (GITHUB_TOKEN, fein abgestuft: nur dieses Repository,
// Berechtigung "Actions: Read and write") und verlässt das Skript nie.
var ANALYSE_REPO = 'obitusde/podcasts';
var ANALYSE_WORKFLOW = 'analyze.yml';
var ANALYSE_SPERRE_SEKUNDEN = 60;   // Doppeltipps und zweite Geräte lösen keinen zweiten Lauf aus

// --- Tagesschau Audiobeiträge ---
// tagesschau.de listet seine kurzen Audiobeiträge (Korrespondenten,
// Börse, Hintergrund) auf einer eigenen Seite. Einen Feed MIT Tondateien
// gibt es nicht - der RSS dort enthält keine MP3-Adressen -, deshalb wird
// die Seite gelesen: Jeder Beitrag steckt dort als JSON im Attribut data-v
// des Players, mit MP3, Titel, Länge und Sendezeit.
// Die Seite zeigt nur die letzten rund 24 Beiträge (etwa 17 Stunden). Damit
// an einem dichten Tag nichts verloren geht, merkt sich der Proxy jeden
// gesehenen Beitrag TAGESSCHAU_STUNDEN lang.
var TAGESSCHAU_AUDIO_URL = 'https://www.tagesschau.de/multimedia/audio';
var TAGESSCHAU_PROP_KEY = 'tagesschauAudio_v1';
var TAGESSCHAU_STUNDEN = 36;
var TAGESSCHAU_MAX = 80;

// --- Titel-Bereinigung "Kommentare und Themen der Woche" ---
// Dieser Feed stellt jedem Titel "Kommentar - " oder "Kommentar zum/zur X: "
// voran, was im schmalen Karten-Layout nur Platz frisst (der Podcast-Name
// steht ja schon über dem Titel). Wird NUR für diesen einen Feed angewendet
// (per URL-Erkennung), nicht generell.
var KOMMENTAR_FEED_URL_MARKER = 'kommentar-100.xml';

function cleanKommentarTitle(title) {
  if (!title) return title;
  var cleaned = title.replace(/^Kommentar\s*[-:]?\s*(?:(?:zu der|zu die|zu den|zum|zur|zu)\s+)?/i, '');
  if (cleaned.length > 0) {
    cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  }
  return cleaned;
}

function doGet(e) {
  var params = e && e.parameter ? e.parameter : {};

  if (params.mode === 'dlftest') {
    return handleDlfTest(params);
  }

  if (params.mode === 'dlfaudio') {
    return handleDlfAudioForFrontend();
  }

  if (params.mode === 'tagesschau') {
    return handleTagesschauAudio();
  }

  if (params.mode === 'gehoert') {
    return jsonResponse({ guid: PropertiesService.getScriptProperties().getProperty('gehoert') || '' });
  }

  if (params.mode === 'analyse') {
    return handleAnalyseAnfrage();
  }

  if (params.mode === 'eigene') {
    return handleEigene();
  }

  if (params.mode === 'serien') {
    return handleSerien(params.feed);
  }

  var feedUrl = params.feed;
  if (!feedUrl) {
    return jsonResponse({ error: 'Parameter "feed" fehlt' });
  }

  var isKommentarFeed = feedUrl.indexOf(KOMMENTAR_FEED_URL_MARKER) !== -1;

  // Optional: nur Episoden ab dieser Mindestlänge (in Sekunden) übernehmen.
  // Nützlich für Feeds, die kurze und lange Ausgaben mischen (z.B. Nachrichten).
  var minDuration = params.minDuration ? parseInt(params.minDuration, 10) : 0;

  // Optional: nur Episoden, deren Titel diesen Text enthält (Gross-/Klein-
  // schreibung egal). Nützlich für Sammel-Feeds mit mehreren Künstlern/Autoren
  // im Titel (z.B. "Dieter Nuhr: ..." aus dem WDR-2-Kabarett-Feed).
  var titleContains = params.titleContains ? params.titleContains.toLowerCase() : '';

  // Gegenstück zu titleContains: Episoden mit diesem Text im Titel werden
  // ausgeschlossen. Damit lässt sich z.B. aus einem Sammel-Feed eine
  // "alle ausser X"-Kachel bauen, parallel zu einer "nur X"-Kachel.
  var titleExcludes = params.titleExcludes ? params.titleExcludes.toLowerCase() : '';

  // Serie: alle Teile liefern (ohne Trailer und ohne Beschreibung).
  var serie = params.serie === '1';

  if (istArdSendung(feedUrl)) return handleArdSendung(feedUrl, titleContains, serie);

  var cache = CacheService.getScriptCache();
  var cacheKey = 'feed_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, feedUrl + '|' + minDuration + '|' + titleContains + '|' + titleExcludes + '|' + serie)
  );
  var cached = cache.get(cacheKey);
  if (cached) {
    return jsonResponse(JSON.parse(cached), true);
  }

  try {
    var response = UrlFetchApp.fetch(feedUrl, {
      muteHttpExceptions: true,
      followRedirects: true
    });

    if (response.getResponseCode() >= 400) {
      return jsonResponse({ error: 'Feed antwortet mit HTTP ' + response.getResponseCode() });
    }

    var xml = response.getContentText();
    var doc = XmlService.parse(xml);
    var root = doc.getRootElement();
    var channel = root.getChild('channel');

    if (!channel) {
      return jsonResponse({ error: 'Kein <channel> im Feed gefunden' });
    }

    var itunesNs = XmlService.getNamespace('itunes', 'http://www.itunes.com/dtds/podcast-1.0.dtd');

    var channelTitle = getText(channel, 'title');
    var channelImage = getChannelImage(channel, itunesNs);

    var items = channel.getChildren('item');
    if (items.length === 0) {
      return jsonResponse({ error: 'Keine Episoden im Feed gefunden' });
    }

    // Wenn nach Mindestdauer oder Titel gefiltert wird, weiter in den Feed
    // hineinschauen, damit trotz übersprungener Episoden genug zusammenkommen.
    // titleContains braucht mehr Tiefe als minDuration, weil bei einem
    // Sammel-Feed mit mehreren Künstlern oft nur jede 6.-8. Episode passt.
    // titleExcludes wirft dagegen nur vereinzelt Episoden raus, braucht also
    // nur wenig zusätzliche Tiefe.
    var scanMultiplier = 1;
    if (minDuration > 0) scanMultiplier = Math.max(scanMultiplier, 8);
    if (titleContains) scanMultiplier = Math.max(scanMultiplier, 15);
    if (titleExcludes) scanMultiplier = Math.max(scanMultiplier, 2);
    var maxEpisodes = serie ? SERIE_MAX_TEILE : MAX_EPISODES;
    var scanLimit = serie ? items.length : Math.min(items.length, MAX_EPISODES * scanMultiplier);
    var episodes = [];

    for (var i = 0; i < scanLimit && episodes.length < maxEpisodes; i++) {
      var item = items[i];
      var enclosure = item.getChild('enclosure');
      var audioUrl = enclosure && enclosure.getAttribute('url') ? enclosure.getAttribute('url').getValue() : null;
      if (!audioUrl) continue; // Episoden ohne Audio (z.B. Trailer) überspringen

      var rawTitle = getText(item, 'title');
      if (titleContains && (!rawTitle || rawTitle.toLowerCase().indexOf(titleContains) === -1)) {
        continue; // Titel passt nicht zum Filter
      }
      if (titleExcludes && rawTitle && rawTitle.toLowerCase().indexOf(titleExcludes) !== -1) {
        continue; // Titel matcht den Ausschluss-Filter
      }

      if (serie && /\btrailer\b/i.test(rawTitle || '')) continue;

      var durationText = getItunesText(item, itunesNs, 'duration');
      var durationSeconds = parseDurationToSeconds(durationText);

      if (minDuration > 0 && (durationSeconds === null || durationSeconds < minDuration)) {
        continue; // zu kurz -> überspringen
      }

      var guidEl = item.getChild('guid');
      var guid = guidEl ? guidEl.getText() : audioUrl;

      episodes.push({
        guid: guid,
        title: isKommentarFeed ? cleanKommentarTitle(rawTitle) : rawTitle,
        pubDate: getText(item, 'pubDate'),
        audioUrl: audioUrl,
        imageUrl: getItemImage(item, itunesNs) || channelImage,
        duration: durationText || null,
        description: serie ? '' : cleanDescription(getText(item, 'description'))
      });
    }

    if (episodes.length === 0) {
      return jsonResponse({ error: 'Keine Episode mit Audio-Datei gefunden' });
    }

    attachAdMarks(episodes); // erkannte Werbe-Grenzen (falls vorhanden) mitliefern

    var result = {
      podcastTitle: channelTitle,
      episodes: episodes
    };

    // Sehr lange Listen passen nicht in den Zwischenspeicher - dann ohne.
    try { cache.put(cacheKey, JSON.stringify(result), CACHE_SECONDS); } catch (e) {}
    return jsonResponse(result, false);
  } catch (err) {
    return jsonResponse({ error: err.toString() });
  }
}

function getText(parent, childName) {
  var child = parent.getChild(childName);
  return child ? child.getText() : null;
}

function cleanDescription(text) {
  if (!text) return null;
  return text.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

function getItunesText(parent, ns, childName) {
  var child = parent.getChild(childName, ns);
  return child ? child.getText() : null;
}

function parseDurationToSeconds(durationText) {
  if (!durationText) return null;
  var parts = durationText.trim().split(':');
  if (parts.some(function(p) { return isNaN(parseInt(p, 10)); })) return null;

  if (parts.length === 1) {
    return parseInt(parts[0], 10);
  } else if (parts.length === 2) {
    return parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
  } else if (parts.length === 3) {
    return parseInt(parts[0], 10) * 3600 + parseInt(parts[1], 10) * 60 + parseInt(parts[2], 10);
  }
  return null;
}

function getChannelImage(channel, itunesNs) {
  var itunesImage = channel.getChild('image', itunesNs);
  if (itunesImage) {
    var href = itunesImage.getAttribute('href');
    if (href) return href.getValue();
  }
  var image = channel.getChild('image');
  if (image) {
    var url = image.getChild('url');
    if (url) return url.getText();
  }
  return null;
}

function getItemImage(item, itunesNs) {
  var itunesImage = item.getChild('image', itunesNs);
  if (itunesImage) {
    var href = itunesImage.getAttribute('href');
    if (href) return href.getValue();
  }
  return null;
}

function jsonResponse(obj, fromCache) {
  obj._cached = !!fromCache;
  obj._version = CODE_VERSION;
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * DIAGNOSE-FEATURE (temporär, nicht produktiv): DLF-Kurzbeiträge testen
 * ------------------------------------------------------------------------
 * Idee: statt der langen "Informationen am Morgen/Mittag/Abend"-Sendungen
 * gibt es evtl. einen Feed mit den einzelnen kurzen Beiträgen daraus
 * (im Podcast-Verzeichnis als "Deutschlandfunk aktuell" gelistet, Ø 6 Min./
 * Folge). Die genaue Feed-URL ist nicht 100% sicher, deshalb werden hier
 * mehrere Kandidaten-URLs LIVE getestet:
 *   1. der vermutete "Deutschlandfunk aktuell"-Feed (an Informationen am
 *      Morgen gehängt: .../podcast-informationen-am-morgen.782.de.podcast.xml)
 *   2-4. die drei Sendungsseiten-URLs 1:1 als .xml (könnten die ganze
 *      Sendung liefern statt Einzelbeiträge, oder gar nicht existieren -
 *      genau das soll dieser Test zeigen)
 *
 * Aufruf:  DEIN_WEBAPP_URL?mode=dlftest
 *   optionale Parameter:
 *     hours=<Zahl>          (Default: 24) - nur Beiträge der letzten X Stunden
 *     simThreshold=<0..1>   (Default: 0.4) - wie ähnlich sich zwei Titel sein
 *                            müssen (Wort-Überlappung), um als mögliches
 *                            Duplikat-Paar zu gelten
 *
 * Gibt eine lesbare HTML-Seite zurück (kein JSON) - einfach die WebApp-URL
 * mit ?mode=dlftest im Browser öffnen.
 */
function handleDlfTest(params) {
  var hoursBack = params.hours ? parseFloat(params.hours) : 24;
  var simThreshold = params.simThreshold ? parseFloat(params.simThreshold) : 0.4;

  var candidates = [
    {
      label: 'Informationen am Morgen (Einzelbeiträge, bestätigt)',
      url: 'https://www.deutschlandfunk.de/informationen-am-morgen-102.xml'
    },
    {
      label: 'Informationen am Abend (Einzelbeiträge, korrigierte URL)',
      url: 'https://www.deutschlandfunk.de/informationen-am-abend-110.xml'
    },
    {
      label: 'Informationen am Mittag (Einzelbeiträge, korrigierte URL)',
      url: 'https://www.deutschlandfunk.de/informationen-am-mittag-102.xml'
    },
    {
      label: 'Wirtschaft und Gesellschaft (neu, noch nicht live gesehen)',
      url: 'https://www.deutschlandfunk.de/wirtschaft-und-gesellschaft-104.xml'
    }
  ];

  var feedResults = [];
  var allItems = []; // Pool für die Duplikat-Analyse über alle Feeds hinweg

  candidates.forEach(function(c) {
    var feedResult = {
      label: c.label,
      url: c.url,
      status: null,
      error: null,
      itemCountTotal: 0,
      episodes: []
    };

    try {
      var resp = UrlFetchApp.fetch(c.url, { muteHttpExceptions: true, followRedirects: true });
      feedResult.status = resp.getResponseCode();

      if (feedResult.status >= 400) {
        feedResult.error = 'HTTP ' + feedResult.status;
      } else {
        var xml = resp.getContentText();
        var doc = XmlService.parse(xml);
        var channel = doc.getRootElement().getChild('channel');

        if (!channel) {
          feedResult.error = 'Kein <channel> im XML gefunden (evtl. keine gültige RSS-Antwort)';
        } else {
          var itunesNs = XmlService.getNamespace('itunes', 'http://www.itunes.com/dtds/podcast-1.0.dtd');
          var items = channel.getChildren('item');
          feedResult.itemCountTotal = items.length;

          var cutoff = new Date(Date.now() - hoursBack * 3600 * 1000);
          var scanLimit = Math.min(items.length, 400);

          for (var i = 0; i < scanLimit; i++) {
            var item = items[i];
            var pubDateText = getText(item, 'pubDate');
            var pubDate = pubDateText ? new Date(pubDateText) : null;
            if (pubDate && pubDate < cutoff) continue;

            var durationText = getItunesText(item, itunesNs, 'duration');
            var durationSeconds = parseDurationToSeconds(durationText);
            var title = getText(item, 'title');

            var ep = {
              title: title,
              pubDate: pubDateText,
              durationSeconds: durationSeconds,
              source: c.label
            };
            feedResult.episodes.push(ep);
            allItems.push(ep);
          }
        }
      }
    } catch (err) {
      feedResult.error = err.toString();
    }

    feedResults.push(feedResult);
  });

  var dupGroups = findDuplicateGroups(allItems, simThreshold);

  return htmlDiagResponse(feedResults, dupGroups, hoursBack, simThreshold);
}

// Normalisiert einen Titel (Kleinschreibung, Satzzeichen raus) und liefert
// ein Set der "bedeutungstragenden" Wörter (>3 Zeichen, ohne Stopwörter).
var DLF_STOPWORDS = ['und', 'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einen',
  'einem', 'einer', 'in', 'im', 'für', 'mit', 'auf', 'zu', 'von', 'nach', 'ist', 'sich', 'auch',
  'wird', 'wurde', 'werden', 'bei', 'über', 'als', 'so', 'noch', 'nicht', 'sind', 'war', 'waren',
  'vor', 'um', 'an', 'aus', 'durch', 'wegen', 'soll', 'sollen', 'können', 'kann', 'mehr'];

function titleWordSet(title) {
  if (!title) return {};
  var norm = title.toLowerCase()
    .replace(/[„“"'’`.,:;!?()\-–—]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  var words = norm.split(' ').filter(function(w) {
    return w.length > 3 && DLF_STOPWORDS.indexOf(w) === -1;
  });
  var set = {};
  words.forEach(function(w) { set[w] = true; });
  return set;
}

function jaccardSimilarity(setA, setB) {
  var keysA = Object.keys(setA);
  var keysB = Object.keys(setB);
  if (keysA.length === 0 || keysB.length === 0) return 0;
  var intersection = 0;
  keysA.forEach(function(k) { if (setB[k]) intersection++; });
  var union = keysA.length + keysB.length - intersection;
  return union === 0 ? 0 : intersection / union;
}

// Gruppiert Beiträge über alle Feeds hinweg nach Titel-Ähnlichkeit
// (Union-Find). Gibt nur Gruppen mit 2+ Beiträgen zurück, sortiert nach
// Dauer aufsteigend (kürzester zuerst = die Empfehlung "behalten").
function findDuplicateGroups(items, threshold) {
  var n = items.length;
  var parent = [];
  for (var i = 0; i < n; i++) parent.push(i);

  function find(x) {
    while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
    return x;
  }
  function union(a, b) {
    var ra = find(a), rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  }

  var wordSets = items.map(function(it) { return titleWordSet(it.title); });

  for (var i = 0; i < n; i++) {
    for (var j = i + 1; j < n; j++) {
      if (jaccardSimilarity(wordSets[i], wordSets[j]) >= threshold) union(i, j);
    }
  }

  var groupsMap = {};
  for (var i = 0; i < n; i++) {
    var root = find(i);
    if (!groupsMap[root]) groupsMap[root] = [];
    groupsMap[root].push(items[i]);
  }

  var groups = [];
  Object.keys(groupsMap).forEach(function(key) {
    if (groupsMap[key].length > 1) {
      groups.push(groupsMap[key].slice().sort(function(a, b) {
        var da = a.durationSeconds || Infinity;
        var db = b.durationSeconds || Infinity;
        return da - db;
      }));
    }
  });

  return groups;
}

function htmlDiagResponse(feedResults, dupGroups, hoursBack, simThreshold) {
  var html = '<html><head><meta charset="utf-8"><title>DLF Diagnose</title>';
  html += '<style>body{font-family:sans-serif;font-size:14px;margin:20px;color:#222;}' +
    'table{border-collapse:collapse;width:100%;margin-bottom:24px;}' +
    'td,th{border:1px solid #ccc;padding:4px 8px;text-align:left;vertical-align:top;}' +
    'th{background:#eee;} .err{color:#b00;font-weight:bold;} .dup{background:#fff3cd;}' +
    'h2{margin-top:32px;} code{background:#f4f4f4;padding:2px 4px;}</style></head><body>';

  html += '<h1>DLF Feed-Diagnose</h1>';
  html += '<p>Zeitfenster: letzte ' + hoursBack + ' Std. &nbsp;|&nbsp; Duplikat-Schwelle (Wort-Überlappung): ' + simThreshold + '</p>';

  feedResults.forEach(function(f) {
    html += '<h2>' + escapeHtml(f.label) + '</h2>';
    html += '<p><code>' + escapeHtml(f.url) + '</code><br>';
    html += 'Status: ' + f.status + (f.error ? ' — <span class="err">' + escapeHtml(f.error) + '</span>' : '') + '<br>';
    html += 'Items im Feed insgesamt: ' + f.itemCountTotal + ' &nbsp;|&nbsp; davon im Zeitfenster: ' + f.episodes.length + '</p>';

    if (f.episodes.length > 0) {
      html += '<table><tr><th>Titel</th><th>Datum</th><th>Dauer</th></tr>';
      f.episodes.forEach(function(ep) {
        var mins = ep.durationSeconds ? Math.round(ep.durationSeconds / 60) + ' Min.' : '?';
        html += '<tr><td>' + escapeHtml(ep.title || '') + '</td><td>' + escapeHtml(ep.pubDate || '') + '</td><td>' + mins + '</td></tr>';
      });
      html += '</table>';
    }
  });

  html += '<h2>Mögliche Duplikate (Themen-Ähnlichkeit über alle Feeds hinweg)</h2>';
  if (dupGroups.length === 0) {
    html += '<p>Keine Duplikat-Kandidaten gefunden.</p>';
  } else {
    dupGroups.forEach(function(group, idx) {
      html += '<table class="dup"><tr><th colspan="4">Gruppe ' + (idx + 1) + '</th></tr>';
      html += '<tr><th>Titel</th><th>Quelle</th><th>Dauer</th><th>Empfehlung</th></tr>';
      group.forEach(function(ep, i) {
        var mins = ep.durationSeconds ? Math.round(ep.durationSeconds / 60) + ' Min.' : '?';
        html += '<tr><td>' + escapeHtml(ep.title || '') + '</td><td>' + escapeHtml(ep.source || '') + '</td><td>' + mins + '</td><td>' + (i === 0 ? 'behalten (kürzeste)' : 'verwerfen') + '</td></tr>';
      });
      html += '</table>';
    });
  }

  html += '</body></html>';
  return HtmlService.createHtmlOutput(html);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * PRODUKTIV-FEATURE: DLF Audiobeiträge
 * ------------------------------------------------------------------------
 * Sammelt Kurzbeiträge (<=5 Min.) aus 4 DLF-Sendungen der letzten
 * DLF_AUDIO_HOURS_BACK Stunden, lässt inhaltliche Duplikate (dieselbe
 * Meldung zu verschiedenen Tageszeiten) per LLM (OpenRouter) gruppieren
 * und behält pro Gruppe nur den kürzesten Beitrag. Das Ergebnis wird in
 * PropertiesService gespeichert (nicht CacheService - das hält nur max.
 * 6h, wir brauchen es aber über den vollen Abstand zwischen den beiden
 * täglichen Trigger-Läufen hinweg verfügbar).
 *
 * WICHTIG: diese Funktion NICHT bei jedem Seitenaufruf laufen lassen,
 * sondern nur per Zeit-Trigger, 2x/Tag:
 *   Apps Script Editor > Uhr-Symbol "Trigger" > Trigger hinzufügen
 *     Funktion: refreshDlfAudioCache
 *     Ereignisquelle: Zeitgesteuert > Tages-Timer > 6 - 7 Uhr
 *   und ein zweites Mal:
 *     Funktion: refreshDlfAudioCache
 *     Ereignisquelle: Zeitgesteuert > Tages-Timer > 12 - 13 Uhr
 *
 * Ist noch kein Ergebnis gespeichert (z.B. direkt nach dem Deployment,
 * bevor der erste Trigger gelaufen ist), liefert das Frontend eine leere
 * Liste zurück statt live nachzuladen - damit nie ungeplant ein
 * LLM-Call durch einen simplen Seitenaufruf ausgelöst wird.
 */
function refreshDlfAudioCache() {
  // Bei der Gelegenheit auch die Tagesschau-Liste wachsen lassen - ohne
  // eigenen Zeitauslöser. Ein Fehler dort darf den DLF-Lauf nicht stoppen.
  try { refreshTagesschauAudio(); } catch (e) { Logger.log('Tagesschau: ' + e.message); }

  var cutoff = new Date(Date.now() - DLF_AUDIO_HOURS_BACK * 3600 * 1000);
  var pool = [];

  DLF_AUDIO_FEEDS.forEach(function(feed) {
    try {
      var resp = UrlFetchApp.fetch(feed.url, { muteHttpExceptions: true, followRedirects: true });
      if (resp.getResponseCode() >= 400) return; // ein Feed down -> Rest trotzdem weitermachen

      var doc = XmlService.parse(resp.getContentText());
      var channel = doc.getRootElement().getChild('channel');
      if (!channel) return;

      var itunesNs = XmlService.getNamespace('itunes', 'http://www.itunes.com/dtds/podcast-1.0.dtd');
      var channelImage = getChannelImage(channel, itunesNs);
      var items = channel.getChildren('item');
      var scanLimit = Math.min(items.length, 200);

      for (var i = 0; i < scanLimit; i++) {
        var item = items[i];
        var pubDateText = getText(item, 'pubDate');
        var pubDate = pubDateText ? new Date(pubDateText) : null;
        if (pubDate && pubDate < cutoff) continue;

        var durationText = getItunesText(item, itunesNs, 'duration');
        var durationSeconds = parseDurationToSeconds(durationText);
        // Alles über 5 Min. raus (deckt u.a. "komplette Sendung"-Einträge
        // bei Informationen am Abend sowie lange Interviews ab). Fehlende
        // Dauer wird NICHT verworfen - besser ein Beitrag zu viel drin als
        // fälschlich einen kurzen zu verlieren, nur weil das Tag fehlt.
        if (durationSeconds !== null && durationSeconds > DLF_AUDIO_MAX_DURATION_SECONDS) continue;

        var enclosure = item.getChild('enclosure');
        var audioUrl = enclosure && enclosure.getAttribute('url') ? enclosure.getAttribute('url').getValue() : null;
        if (!audioUrl) continue;

        var guidEl = item.getChild('guid');
        var guid = guidEl ? guidEl.getText() : audioUrl;

        pool.push({
          guid: guid,
          title: getText(item, 'title'),
          pubDate: pubDateText,
          pubDateMs: pubDate ? pubDate.getTime() : 0,
          audioUrl: audioUrl,
          imageUrl: getItemImage(item, itunesNs) || channelImage,
          durationSeconds: durationSeconds,
          source: feed.name
        });
      }
    } catch (err) {
      // einzelnen Feed überspringen, Rest weiterlaufen lassen
    }
  });

  if (pool.length === 0) {
    saveDlfAudioResult({ podcastTitle: 'DLF Audiobeiträge', episodes: [], lastUpdated: new Date().toISOString() });
    return;
  }

  // Keine KI mehr hier (v3.0): Der Zeitauslöser läuft auch an Tagen, an
  // denen niemand zuhört, und darf deshalb nichts kosten. Dasselbe Thema aus
  // verschiedenen Sendungen sortiert die App aus - per KI erst nach "Ja"
  // (mode "sammlungki"), sonst mit ihrer kostenlosen Titel-Regel.
  var episodes = pool
    .sort(function(a, b) { return b.pubDateMs - a.pubDateMs; })
    .map(function(ep) {
      return {
        guid: ep.guid,
        title: ep.title,
        pubDate: ep.pubDate,
        audioUrl: ep.audioUrl,
        imageUrl: ep.imageUrl,
        duration: ep.durationSeconds !== null ? String(ep.durationSeconds) : null,
        description: null
      };
    });

  saveDlfAudioResult({ podcastTitle: 'DLF Audiobeiträge', episodes: episodes, lastUpdated: new Date().toISOString() });

  // Die frühere Werbe-Erkennung hier (refreshAdMarks) läuft NICHT mehr mit.
  // Sie hat bei jedem Trigger-Lauf die neueste Handelsblatt-Folge
  // transkribiert und bezahlt, obwohl die App ihr Ergebnis seit der Analyse
  // auf GitHub gar nicht mehr benutzt. Die Analyse läuft jetzt nur noch auf
  // Anfrage aus der App (handleAnalyseAnfrage).
}

/**
 * POST-Aufrufe der App. Der Körper ist JSON als text/plain (so braucht der
 * Browser keine Vorab-Anfrage, die Apps Script nicht beantworten kann).
 */
function doPost(e) {
  var body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) {
    return jsonResponse({ ok: false, error: 'Körper ist kein JSON' });
  }
  if (body.mode === 'sammlungki') return handleSammlungKi(body.items);
  // Die App meldet, welche Folge gerade gehört wird - der Nachtlauf auf
  // GitHub behält sie dann im Speicher.
  if (body.mode === 'gehoert') {
    PropertiesService.getScriptProperties().setProperty('gehoert', String(body.guid || '').substring(0, 200));
    return jsonResponse({ ok: true });
  }
  if (body.mode === 'podcastNeu') return handlePodcastNeu(body);
  if (body.mode === 'podcastWeg') return handlePodcastWeg(body);
  return jsonResponse({ ok: false, error: 'unbekannter mode' });
}

/**
 * Sammlung: Welche Beiträge behandeln dasselbe Thema?
 * Eingabe: [{nr, titel, quelle, sekunden}], Antwort: {ok, groups: [[nr, nr], ...]}.
 * Welcher Beitrag einer Gruppe bleibt, entscheidet die App (sie weiss, was
 * schon gehört ist). Gleiche Liste -> Antwort aus dem Cache, kein neuer Aufruf.
 * Kostet einen Modellaufruf; die App ruft das nur nach "Ja" auf.
 */
function handleSammlungKi(items) {
  if (!Array.isArray(items) || items.length < 2) return jsonResponse({ ok: true, groups: [] });
  items = items.slice(0, SAMMLUNG_KI_MAX_BEITRAEGE).map(function(it) {
    return {
      nr: Number(it.nr),
      titel: String(it.titel || '').substring(0, 200),
      quelle: String(it.quelle || '').substring(0, 60),
      sekunden: it.sekunden ? Number(it.sekunden) : null
    };
  });

  var cache = CacheService.getScriptCache();
  var hash = Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(items), Utilities.Charset.UTF_8));
  var cached = cache.get('sammlungki_' + hash);
  if (cached) return jsonResponse({ ok: true, groups: JSON.parse(cached) }, true);

  // Tageszähler als Schutz gegen fremde Aufrufe der öffentlichen Web-App.
  var props = PropertiesService.getScriptProperties();
  var heute = Utilities.formatDate(new Date(), 'Europe/Zurich', 'yyyy-MM-dd');
  var zaehler = {};
  try { zaehler = JSON.parse(props.getProperty('sammlungki_zaehler') || '{}'); } catch (err) {}
  if (zaehler.tag !== heute) zaehler = { tag: heute, n: 0 };
  if (zaehler.n >= SAMMLUNG_KI_MAX_PRO_TAG) {
    return jsonResponse({ ok: false, error: 'Tageslimit für KI-Aufrufe erreicht' });
  }
  zaehler.n++;
  props.setProperty('sammlungki_zaehler', JSON.stringify(zaehler));

  var prompt = 'Du bekommst eine JSON-Liste kurzer Radio-Nachrichtenbeiträge (Felder: nr, titel, quelle, sekunden) ' +
    'von Deutschlandfunk, tagesschau und anderen Sendern.\n' +
    'Gruppiere die Beiträge, die über dasselbe Ereignis bzw. dieselbe Meldung berichten, auch wenn der Titel ' +
    'ganz anders formuliert ist oder die Quelle eine andere ist (z.B. dieselbe Meldung morgens und mittags, ' +
    'oder bei tagesschau und Deutschlandfunk). Verschiedene Aspekte eines grossen Themas, die jeweils eigene ' +
    'Neuigkeiten bringen, sind KEINE Gruppe.\n' +
    'Antworte AUSSCHLIESSLICH mit einem JSON-Objekt dieser Form, ohne Markdown und ohne Text davor oder danach:\n' +
    '{"groups": [[3, 7], [1, 5, 9]]}\n' +
    'Jede innere Liste enthält die "nr"-Werte einer Gruppe von mindestens 2 Beiträgen. ' +
    'Beiträge ohne Doppel NICHT auflisten.\n\nBeiträge:\n' + JSON.stringify(items);

  try {
    var resp = UrlFetchApp.fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + getOpenRouterKey() },
      payload: JSON.stringify({ model: SAMMLUNG_KI_MODEL, temperature: 0, messages: [{ role: 'user', content: prompt }] }),
      muteHttpExceptions: true
    });
    if (resp.getResponseCode() >= 400) {
      return jsonResponse({ ok: false, error: 'OpenRouter HTTP ' + resp.getResponseCode() + ': ' + resp.getContentText().substring(0, 200) });
    }
    var data = JSON.parse(resp.getContentText());
    var text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!text) return jsonResponse({ ok: false, error: 'Leere Antwort der KI' });
    var m = String(text).match(/\{[\s\S]*\}/);
    if (!m) return jsonResponse({ ok: false, error: 'KI-Antwort nicht lesbar: ' + String(text).substring(0, 200) });
    var gueltig = {};
    items.forEach(function(it) { gueltig[it.nr] = true; });
    var groups = (JSON.parse(m[0]).groups || [])
      .map(function(g) { return (Array.isArray(g) ? g : []).map(Number).filter(function(n) { return gueltig[n]; }); })
      .filter(function(g) { return g.length >= 2; });
    try { cache.put('sammlungki_' + hash, JSON.stringify(groups), 21600); } catch (err) {}
    return jsonResponse({ ok: true, groups: groups, model: SAMMLUNG_KI_MODEL });
  } catch (err) {
    return jsonResponse({ ok: false, error: 'KI-Fehler: ' + err.message });
  }
}

function handleDlfAudioForFrontend() {
  var stored = loadPropertyChunked(DLF_AUDIO_PROP_KEY);
  if (!stored) {
    // Noch kein Trigger-Lauf gab es bisher - bewusst KEIN Live-Scan hier,
    // damit nie ein Seitenaufruf ungeplant einen LLM-Call auslöst.
    return jsonResponse({
      podcastTitle: 'DLF Audiobeiträge',
      episodes: [],
      error: 'Noch keine Daten - der erste Trigger-Lauf (refreshDlfAudioCache) steht noch aus'
    });
  }
  return jsonResponse(JSON.parse(stored), true);
}

/**
 * Stösst die Analyse auf GitHub an. Antwort an die App:
 *   {ok: true, gestartet: <Zeit>}              Lauf angestossen
 *   {ok: true, schonAngefordert: true}         vor weniger als einer Minute schon geschehen
 *   {ok: false, error: <Text>}                 Token fehlt oder GitHub lehnt ab
 * Der Lauf selbst ist durch den Schalter "anfrage" im Workflow geschützt und
 * analysiert nur Folgen, die noch keine Analyse haben - mehrfaches Anstossen
 * kostet also nichts extra.
 */
function handleAnalyseAnfrage() {
  var token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
  if (!token) return jsonResponse({ ok: false, error: 'GITHUB_TOKEN fehlt in den Script Properties' });

  var cache = CacheService.getScriptCache();
  if (cache.get('analyse_angestossen')) return jsonResponse({ ok: true, schonAngefordert: true });

  var res;
  try {
    res = UrlFetchApp.fetch(
      'https://api.github.com/repos/' + ANALYSE_REPO + '/actions/workflows/' + ANALYSE_WORKFLOW + '/dispatches',
      {
        method: 'post',
        contentType: 'application/json',
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28'
        },
        payload: JSON.stringify({ ref: 'main', inputs: { anfrage: 'true' } }),
        muteHttpExceptions: true
      }
    );
  } catch (err) {
    return jsonResponse({ ok: false, error: 'GitHub nicht erreichbar: ' + err.message });
  }

  var code = res.getResponseCode();
  if (code !== 204) {
    // 401: Token falsch oder abgelaufen. 403/404: Token darf "Actions" nicht.
    return jsonResponse({ ok: false, error: 'GitHub antwortet mit HTTP ' + code });
  }
  try { cache.put('analyse_angestossen', '1', ANALYSE_SPERRE_SEKUNDEN); } catch (e) {}
  return jsonResponse({ ok: true, gestartet: new Date().toISOString() });
}

// --- Werbefreie Folgen: morgens per Zeitgeber starten ---
// Der Zeitplan von GitHub selbst ist unzuverlässig, deshalb stösst Google den
// Lauf an. Ohne neue Folge endet er nach Sekunden und kostet nichts.
var WERBEFREI_WORKFLOW = 'werbefrei.yml';
var WERBEFREI_STUNDEN = [5, 6, 7, 8, 12];   // Uhr, Europe/Zurich

/** Einmal von Hand ausführen: legt die Zeitauslöser an und startet sofort einen Lauf. */
function zeitgeberEinrichten() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'starteWerbefrei') ScriptApp.deleteTrigger(t);
  });
  WERBEFREI_STUNDEN.forEach(function (stunde) {
    ScriptApp.newTrigger('starteWerbefrei').timeBased().everyDays(1)
      .atHour(stunde).nearMinute(15).inTimezone('Europe/Zurich').create();
  });
  Logger.log(WERBEFREI_STUNDEN.length + ' Zeitgeber angelegt.');
  starteWerbefrei();
}

/** Stösst den Lauf auf GitHub an. Ein Fehler meldet Google per E-Mail. */
function starteWerbefrei() {
  var token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
  if (!token) throw new Error('GITHUB_TOKEN fehlt in den Script Properties');
  var res = UrlFetchApp.fetch(
    'https://api.github.com/repos/' + ANALYSE_REPO + '/actions/workflows/' + WERBEFREI_WORKFLOW + '/dispatches',
    {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      payload: JSON.stringify({ ref: 'main' }),
      muteHttpExceptions: true
    }
  );
  if (res.getResponseCode() !== 204) throw new Error('GitHub antwortet mit HTTP ' + res.getResponseCode());
  Logger.log('Lauf angestossen.');
}

// --- Selbst hinzugefügte Podcasts -----------------------------------------
// Sie stehen als gewöhnliche Zeilen in der Tabelle "Podcast-Konfiguration".
// Die ID beginnt mit "eigen-" - NUR solche Zeilen darf die App ändern.
// "eigen-s-..." = Serie (Teil 1 zuerst), "eigen-n-..." = neueste zuerst.
var TABELLE_ID = '1V4xwa3wT8RdRpKyI88jVOPGFYwKwTN0luh8kEAy8Qv0';
var EIGENE_MAX = 30;           // die Web-App ist öffentlich: Obergrenze
var SERIE_MAX_TEILE = 200;
var ARD_MAX_FOLGEN = 1000;

/** Einmal von Hand ausführen, damit Google den Zugriff auf die Tabelle erlaubt. */
function tabelleTesten() {
  var t = tabelleLesen();
  Logger.log('Tabelle gelesen: ' + (t.werte.length - 1) + ' Zeilen.');
  t.blatt.getRange(1, 1).setValue(t.werte[0][0]);   // prüft auch das Schreiben
  Logger.log('Schreiben erlaubt.');
}

function spaltenName(text) {
  return String(text).toLowerCase()
    .replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/ß/g, 'ss')
    .replace(/\(.*?\)/g, '').replace(/[^a-z]/g, '');
}

function tabelleLesen() {
  var blatt = SpreadsheetApp.openById(TABELLE_ID).getSheets()[0];
  var werte = blatt.getDataRange().getValues();
  var spalte = {};
  werte[0].forEach(function (kopf, i) { spalte[spaltenName(kopf)] = i; });
  ['id', 'name', 'feedurl', 'nurtitelmit'].forEach(function (k) {
    if (spalte[k] === undefined) throw new Error('In der Tabelle fehlt die Spalte ' + k);
  });
  return { blatt: blatt, werte: werte, spalte: spalte };
}

function eigeneAus(t) {
  return t.werte.slice(1).filter(function (z) {
    return String(z[t.spalte.id]).indexOf('eigen-') === 0 &&
      String(z[t.spalte.aktiv]).toLowerCase() !== 'nein';
  }).map(function (z) {
    return {
      id: String(z[t.spalte.id]),
      name: String(z[t.spalte.name]),
      feed: String(z[t.spalte.feedurl]),
      titleContains: String(z[t.spalte.nurtitelmit] || ''),
      serie: String(z[t.spalte.id]).indexOf('eigen-s-') === 0
    };
  });
}

function handleEigene() {
  try {
    return jsonResponse({ ok: true, podcasts: eigeneAus(tabelleLesen()) });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err.message || err) });
  }
}

// Text für eine Tabellenzelle: nie als Formel auswerten lassen.
function zelle(text, laenge) {
  return String(text || '').replace(/[\r\n\t]+/g, ' ').trim().replace(/^[=+\-@\s]+/, '').substring(0, laenge);
}

function handlePodcastNeu(body) {
  var feed = String(body.feed || '').trim();
  var name = zelle(body.name, 80);
  var filter = zelle(body.filter, 80);
  if (!/^https?:\/\/[^\s"'<>]{4,400}$/.test(feed)) return jsonResponse({ ok: false, error: 'Keine gültige Feed-Adresse' });
  if (!name) return jsonResponse({ ok: false, error: 'Name fehlt' });

  var sperre = LockService.getScriptLock();
  try {
    sperre.waitLock(10000);
    var t = tabelleLesen();
    var eigene = eigeneAus(t);
    if (eigene.length >= EIGENE_MAX) return jsonResponse({ ok: false, error: 'Zu viele eigene Podcasts - bitte zuerst einen löschen' });
    if (eigene.some(function (p) { return p.feed === feed && p.titleContains === filter; })) {
      return jsonResponse({ ok: false, error: 'Diesen Podcast gibt es schon' });
    }
    var namen = t.werte.slice(1).map(function (z) { return String(z[t.spalte.name]); });
    var frei = name;
    for (var n = 2; namen.indexOf(frei) !== -1; n++) frei = name + ' (' + n + ')';

    var id = 'eigen-' + (body.serie ? 's' : 'n') + '-' + Date.now().toString(36);
    var zeile = t.werte[0].map(function () { return ''; });
    var setze = function (spalte, wert) { if (t.spalte[spalte] !== undefined) zeile[t.spalte[spalte]] = wert; };
    setze('id', id);
    setze('aktiv', 'ja');
    setze('name', frei);
    setze('feedurl', feed);
    setze('nurtitelmit', filter);
    setze('werbung', 'nein');        // nie in die bezahlte Analyse
    setze('sprungmarken', 'nein');
    setze('folgen', 1);
    setze('sammlung', 'nein');
    t.blatt.appendRow(zeile);
    return jsonResponse({ ok: true, podcast: { id: id, name: frei, feed: feed, titleContains: filter, serie: !!body.serie } });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err.message || err) });
  } finally {
    sperre.releaseLock();
  }
}

function handlePodcastWeg(body) {
  var id = String(body.id || '');
  if (id.indexOf('eigen-') !== 0) return jsonResponse({ ok: false, error: 'Nur selbst hinzugefügte Podcasts können gelöscht werden' });
  var sperre = LockService.getScriptLock();
  try {
    sperre.waitLock(10000);
    var t = tabelleLesen();
    for (var i = t.werte.length - 1; i >= 1; i--) {
      if (String(t.werte[i][t.spalte.id]) === id) t.blatt.deleteRow(i + 1);
    }
    return jsonResponse({ ok: true });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err.message || err) });
  } finally {
    sperre.releaseLock();
  }
}

/**
 * Teilserien eines Feeds, erkannt am gemeinsamen Titelanfang vor ":" oder "|"
 * ("Staatsgeheimnis 9/11: Cover-Up (1/5)"). Trailer zählen nicht.
 */
function serienAusTiteln(titel) {
  var gruppen = {};
  var reihenfolge = [];
  var zaehle = function (filter, name) {
    if (!gruppen[filter]) {
      gruppen[filter] = { filter: filter, name: name, anzahl: 0 };
      reihenfolge.push(filter);
    }
    gruppen[filter].anzahl++;
  };
  titel.forEach(function (t) {
    if (!t || /\btrailer\b/i.test(t)) return;
    // "REIHE (1/5) - Folgentitel"
    var n = /^(.{3,80}?)\s*\(\d+\s*\/\s*\d+\)/.exec(t);
    if (n) zaehle(n[1] + ' (', n[1]);
    // "Reihe: Folgentitel" oder "Reihe | Folgentitel"
    var m = /^(.{3,60}?)\s*([:|])\s/.exec(t);
    if (m) zaehle(t.substring(0, t.indexOf(m[2], m[1].length) + 1), m[1]);
  });
  var alle = reihenfolge.map(function (f) { return gruppen[f]; })
    .filter(function (g) { return g.anzahl >= 2; });
  // "RIEFENSTAHL:" und "RIEFENSTAHL: ... (" meinen dieselben Folgen: nur die genauere.
  return alle.filter(function (g) {
    return !alle.some(function (h) {
      return h !== g && /\($/.test(h.filter) && h.anzahl === g.anzahl && h.filter.indexOf(g.filter) === 0;
    });
  }).slice(0, 12);
}

// --- ARD-Sendungen ohne Umweg ----------------------------------------------
// Ein ARD-Sounds-Link enthält die Kennung der Sendung. Als "Feed-Adresse"
// steht dann die Adresse der ARD-Schnittstelle in der Tabelle.
function istArdSendung(url) {
  return /^https:\/\/api\.ardaudiothek\.de\/programsets\/urn:ard:show:[0-9a-z]+$/i.test(url || '');
}

/** {name, folgen: [...]} - neueste zuerst. */
function ardLesen(url) {
  // Sammelsendungen haben Hunderte Folgen: seitenweise alles lesen.
  var sendung = null;
  var knoten = [];
  for (var ab = 0; ab < ARD_MAX_FOLGEN; ab += 200) {
    var res = UrlFetchApp.fetch(url + '?offset=' + ab + '&limit=200', { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() >= 400) throw new Error('ARD antwortet mit HTTP ' + res.getResponseCode());
    var seite = (JSON.parse(res.getContentText()).data || {}).programSet;
    if (!seite) throw new Error('Sendung bei der ARD nicht gefunden');
    sendung = sendung || seite;
    var neue = (seite.items || {}).nodes || [];
    knoten = knoten.concat(neue);
    if (neue.length < 200) break;
  }
  var bild = function (x) {
    var u = x && x.image && (x.image.url1X1 || x.image.url) || '';
    return u.replace('{width}', '448');
  };
  var gesehen = {};
  var folgen = knoten.map(function (n) {
    var ton = (n.audios || [])[0] || {};
    return {
      guid: String(n.id || ton.url || ''),
      title: n.title || '',
      pubDate: n.publishDate || n.publicationStartDateAndTime || '',
      audioUrl: ton.url || ton.downloadUrl || '',
      imageUrl: bild(n) || bild(sendung),
      duration: n.duration ? String(n.duration) : null,
      description: ''
    };
  }).filter(function (f) {
    if (!f.audioUrl || gesehen[f.guid]) return false;
    gesehen[f.guid] = true;
    return true;
  });
  folgen.sort(function (a, b) { return (Date.parse(b.pubDate) || 0) - (Date.parse(a.pubDate) || 0); });
  return { name: sendung.title || 'ARD', folgen: folgen };
}

function handleArdSendung(url, titleContains, serie) {
  var cache = CacheService.getScriptCache();
  var schluessel = 'ard_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, url + '|' + titleContains + '|' + serie));
  var gemerkt = cache.get(schluessel);
  if (gemerkt) return jsonResponse(JSON.parse(gemerkt), true);
  try {
    var ard = ardLesen(url);
    var folgen = ard.folgen.filter(function (f) {
      if (titleContains && f.title.toLowerCase().indexOf(titleContains) === -1) return false;
      return !(serie && /\btrailer\b/i.test(f.title));
    }).slice(0, serie ? SERIE_MAX_TEILE : MAX_EPISODES);
    if (!folgen.length) return jsonResponse({ error: 'Keine Episode mit Audio-Datei gefunden' });
    var ergebnis = { podcastTitle: ard.name, episodes: folgen };
    try { cache.put(schluessel, JSON.stringify(ergebnis), CACHE_SECONDS); } catch (e) {}
    return jsonResponse(ergebnis);
  } catch (err) {
    return jsonResponse({ error: String(err.message || err) });
  }
}

function serienAntwort(name, titel) {
  return jsonResponse({
    ok: true,
    name: name,
    anzahl: titel.filter(function (t) { return !/\btrailer\b/i.test(t); }).length,
    gruppen: serienAusTiteln(titel)
  });
}

function handleSerien(feedUrl) {
  if (!/^https?:\/\//.test(feedUrl || '')) return jsonResponse({ ok: false, error: 'Keine Feed-Adresse' });
  try {
    if (istArdSendung(feedUrl)) {
      var ard = ardLesen(feedUrl);
      return serienAntwort(ard.name, ard.folgen.map(function (f) { return f.title; }));
    }
    var res = UrlFetchApp.fetch(feedUrl, { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() >= 400) return jsonResponse({ ok: false, error: 'Feed antwortet mit HTTP ' + res.getResponseCode() });
    var channel = XmlService.parse(res.getContentText()).getRootElement().getChild('channel');
    if (!channel) return jsonResponse({ ok: false, error: 'Das ist kein Podcast-Feed' });
    var titel = channel.getChildren('item')
      .filter(function (item) { return item.getChild('enclosure'); })
      .map(function (item) { return getText(item, 'title') || ''; });
    return serienAntwort(getText(channel, 'title'), titel);
  } catch (err) {
    return jsonResponse({ ok: false, error: 'Feed nicht lesbar: ' + (err.message || err) });
  }
}

/**
 * Tagesschau-Audiobeiträge als Feed für die App: neueste zuerst, im selben
 * Format wie ein normaler Feed. Liest die Seite höchstens alle 10 Minuten
 * (CACHE_SECONDS) und mischt das Ergebnis in die gemerkte Liste.
 */
function handleTagesschauAudio() {
  var cache = CacheService.getScriptCache();
  var cached = cache.get('tagesschau_feed');
  if (cached) return jsonResponse(JSON.parse(cached), true);

  var episodes;
  try {
    episodes = refreshTagesschauAudio();
  } catch (err) {
    // Seite nicht erreichbar: lieber die gemerkte Liste als gar nichts
    var stored = loadPropertyChunked(TAGESSCHAU_PROP_KEY);
    episodes = stored ? JSON.parse(stored) : [];
    if (!episodes.length) return jsonResponse({ error: 'tagesschau.de nicht lesbar: ' + err.message });
  }
  var result = { podcastTitle: 'Tagesschau Audio', episodes: episodes };
  try { cache.put('tagesschau_feed', JSON.stringify(result), CACHE_SECONDS); } catch (e) {}
  return jsonResponse(result);
}

/**
 * Liest die Audio-Seite, mischt neue Beiträge in die gemerkte Liste und
 * gibt die Liste zurück. Wird auch vom DLF-Zeitauslöser mit aufgerufen,
 * damit die Liste wächst, selbst wenn die App eine Weile nicht offen war.
 */
function refreshTagesschauAudio() {
  var resp = UrlFetchApp.fetch(TAGESSCHAU_AUDIO_URL, { muteHttpExceptions: true, followRedirects: true });
  if (resp.getResponseCode() >= 400) throw new Error('HTTP ' + resp.getResponseCode());
  var neu = parseTagesschauAudio(resp.getContentText());
  if (!neu.length) throw new Error('keine Beiträge auf der Seite gefunden');

  var stored = loadPropertyChunked(TAGESSCHAU_PROP_KEY);
  var alle = mergeTagesschau(stored ? JSON.parse(stored) : [], neu, Date.now());
  savePropertyChunked(TAGESSCHAU_PROP_KEY, JSON.stringify(alle));
  return alle;
}

// Reine Funktion (ohne Google-Dienste), damit sie sich testen lässt.
function parseTagesschauAudio(html) {
  var episodes = [];
  var re = /data-v="([^"]*AU-\d{8}[^"]*)"/g;
  var m;
  while ((m = re.exec(html)) !== null) {
    try {
      var j = JSON.parse(decodeHtmlAttr(m[1]));
      var meta = j.mc && j.mc.meta;
      var media = j.mc && j.mc.streams && j.mc.streams[0] && j.mc.streams[0].media;
      if (!meta || !media || !media.length) continue;
      // Die normale Fassung (128 kbit/s), nicht die .hi.mp3 - halb so gross.
      var mp3 = null;
      for (var i = 0; i < media.length; i++) {
        if (/\.mp3$/i.test(media[i].url) && !/\.hi\.mp3$/i.test(media[i].url)) { mp3 = media[i].url; break; }
      }
      if (!mp3) mp3 = media[0].url;
      var datum = parseIsoOffset(meta.broadcastedOnDateTime);
      var bild = null;
      if (meta.images && meta.images[0] && meta.images[0].url) {
        var groesse = j.pc && j.pc.generic && j.pc.generic.imageTemplateConfig &&
          j.pc.generic.imageTemplateConfig.size && j.pc.generic.imageTemplateConfig.size[0] &&
          j.pc.generic.imageTemplateConfig.size[0].value;
        bild = groesse ? meta.images[0].url.replace('{size}', groesse).replace('{width}', '320') : null;
      }
      episodes.push({
        guid: mp3.split('/').pop().replace(/\.mp3$/i, ''),
        title: meta.title || '(ohne Titel)',
        pubDate: datum ? datum.toUTCString() : null,
        pubMs: datum ? datum.getTime() : 0,
        audioUrl: mp3,
        imageUrl: bild,
        duration: meta.durationSeconds ? String(meta.durationSeconds) : null,
        description: String(meta.synopsis || '').replace(/^Autor\/in:\s*/, '')
      });
    } catch (e) { /* ein kaputter Eintrag soll den Rest nicht stören */ }
  }
  return episodes;
}

// Alte und neue Liste zusammenführen: nach guid eindeutig, zu alte raus,
// gleicher Titel nur einmal (die längere Fassung bleibt), neueste zuerst.
function mergeTagesschau(alt, neu, jetztMs) {
  var grenze = jetztMs - TAGESSCHAU_STUNDEN * 3600 * 1000;
  var nachGuid = {};
  alt.concat(neu).forEach(function (e) {
    if (!e || !e.guid || (e.pubMs && e.pubMs < grenze)) return;
    nachGuid[e.guid] = e;
  });
  var nachTitel = {};
  Object.keys(nachGuid).forEach(function (k) {
    var e = nachGuid[k];
    var t = String(e.title).toLowerCase().trim();
    var bisher = nachTitel[t];
    if (!bisher || Number(e.duration || 0) > Number(bisher.duration || 0)) nachTitel[t] = e;
  });
  return Object.keys(nachTitel).map(function (t) { return nachTitel[t]; })
    .sort(function (a, b) { return (b.pubMs || 0) - (a.pubMs || 0); })
    .slice(0, TAGESSCHAU_MAX);
}

function decodeHtmlAttr(s) {
  return s.replace(/&quot;/g, '"').replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(Number(n)); })
    .replace(/&#x([0-9a-f]+);/gi, function (_, n) { return String.fromCharCode(parseInt(n, 16)); })
    .replace(/&amp;/g, '&');
}

// "2026-11-06T13:35:00+0000" -> Date. Date.parse versteht die Zeitzone
// ohne Doppelpunkt nicht überall, deshalb von Hand.
function parseIsoOffset(text) {
  var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|([+-])(\d{2}):?(\d{2}))?$/.exec(String(text || ''));
  if (!m) return null;
  var ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  if (m[8]) ms -= (m[8] === '-' ? -1 : 1) * ((+m[9]) * 60 + (+m[10])) * 60000;
  return new Date(ms);
}

function saveDlfAudioResult(result) {
  savePropertyChunked(DLF_AUDIO_PROP_KEY, JSON.stringify(result));
}

// --- Chunked PropertiesService-Speicher ---
// PropertiesService erlaubt max. 9 KB pro Property. Damit die
// Episodenliste (Titel + Audio-/Bild-URLs) nicht an dieses Limit stösst,
// wird der JSON-String in mehrere kleinere Properties aufgeteilt und beim
// Lesen wieder zusammengesetzt.
var PROP_CHUNK_SIZE = 8000; // Sicherheitsabstand zum 9-KB-Limit

function savePropertyChunked(baseKey, str) {
  var props = PropertiesService.getScriptProperties();

  var oldCount = parseInt(props.getProperty(baseKey + '_count') || '0', 10);
  for (var i = 0; i < oldCount; i++) props.deleteProperty(baseKey + '_' + i);

  var chunks = [];
  for (var i = 0; i < str.length; i += PROP_CHUNK_SIZE) {
    chunks.push(str.substring(i, i + PROP_CHUNK_SIZE));
  }
  chunks.forEach(function(chunk, idx) {
    props.setProperty(baseKey + '_' + idx, chunk);
  });
  props.setProperty(baseKey + '_count', String(chunks.length));
}

function loadPropertyChunked(baseKey) {
  var props = PropertiesService.getScriptProperties();
  var count = parseInt(props.getProperty(baseKey + '_count') || '0', 10);
  if (count === 0) return null;
  var parts = [];
  for (var i = 0; i < count; i++) {
    parts.push(props.getProperty(baseKey + '_' + i) || '');
  }
  return parts.join('');
}
/**
 * WERBE-ERKENNUNG UND THEMEN-GLIEDERUNG
 * ------------------------------------------------------------------------
 * Transkribiert die neuesten Folgen ausgewählter Podcasts und bestimmt
 * daraus zwei Dinge:
 *   1. adRanges  - Zeitbereiche mit Werbung (Anfang, Mitte, Ende), die der
 *                  Player beim Abspielen automatisch überspringt
 *   2. chapters  - die Themen der Folge mit Startzeit, damit man im Player
 *                  "Thema überspringen" drücken kann
 *
 * Ablauf pro Folge (Kosten < 1 Cent, Dauer ca. 15-30 Sek.):
 *   MP3 laden -> OpenRouter-Transkription (Whisper, mit Zeitstempeln)
 *   -> ein kleiner Text-Aufruf an ein günstiges LLM, das die Werbeblöcke
 *      und Themen MIT ZEILENNUMMERN benennt (nicht mit Sekunden!)
 *   -> die Sekunden holen wir uns selbst aus dem Transkript.
 *
 * Genau daran war der direkte Weg ("Modell hört die MP3 und nennt die
 * Sekunde") gescheitert: Sprachmodelle schätzen Zeitpunkte im Audio
 * schlecht. Über die Zeilennummern im Transkript sind die Sekunden exakt.
 *
 * Läuft automatisch am Ende von refreshDlfAudioCache() mit, es ist also
 * KEIN zusätzlicher Zeit-Trigger nötig.
 */

// Welche Podcasts analysiert werden sollen. Weitere Einträge sind möglich -
// jede analysierte Folge kostet rund 0,2 Cent.
var AD_DETECT_PODCASTS = [
  {
    name: 'Handelsblatt Morning Briefing',
    feed: 'https://handelsblatt-morningbriefing.podigee.io/feed/mp3',
    episodes: 2,  // wie viele der neuesten Folgen pro Lauf geprüft werden
    // Aufbau der Sendung im Klartext. Geht direkt in den Prompt und ist der
    // wirksamste Hebel, wenn die Erkennung mal danebenliegt: hier einfach
    // beschreiben, wie die Folge tatsächlich aufgebaut ist.
    structure:
      'Die Folge ist immer gleich aufgebaut: (1) kurze Vorstellung der Themen ' +
      'durch den Moderator, (2) ein Werbeblock mit Sponsorenhinweis, ' +
      '(3) die einzelnen Themen, dazwischen können weitere Werbeblöcke liegen, ' +
      '(4) am Schluss ein Werbeblock bzw. Abspann mit Hinweisen auf andere Angebote.'
  }
];

var AD_DETECT_STT_MODEL     = 'openai/whisper-large-v3-turbo'; // ca. $0.000003/Sek. Audio
var AD_DETECT_STT_FALLBACK  = 'openai/whisper-large-v3';       // falls Turbo keine Zeitstempel liefert
var AD_DETECT_TEXT_MODEL    = 'google/gemini-3.1-flash-lite';  // findet Werbung/Themen im Transkript
var AD_DETECT_PROP_KEY      = 'episodeAnalysis_v2';
var AD_DETECT_KEEP          = 20;   // so viele analysierte Folgen werden aufbewahrt
var AD_DETECT_MAX_AUDIO_MB  = 30;   // grössere Dateien werden übersprungen
var AD_DETECT_MIN_CONTENT   = 120;  // Plausibilität: mind. 2 Min. redaktioneller Teil
var AD_PAD_BEFORE           = 0.3;  // Sekunden Vorlauf, damit kein erstes Wort abgeschnitten wird
var AD_PAD_AFTER            = 0.4;  // Sekunden Nachlauf am Ende eines Beitrags

/**
 * Einstiegspunkt: analysiert die neuesten, noch nicht analysierten Folgen.
 * Wird von refreshDlfAudioCache() mit aufgerufen.
 */
function refreshAdMarks() {
  var store = loadEpisodeAnalysis();
  var changed = false;

  AD_DETECT_PODCASTS.forEach(function(cfg) {
    var episodes;
    try {
      episodes = fetchEpisodesForAnalysis(cfg.feed);
    } catch (err) {
      Logger.log('Feed für Analyse nicht ladbar (' + cfg.name + '): ' + err);
      return;
    }

    episodes.slice(0, cfg.episodes || 1).forEach(function(ep) {
      ep.structure = cfg.structure || '';
      if (store[ep.guid]) return; // schon analysiert
      try {
        var analysis = analyzeEpisode(ep);
        if (analysis) {
          store[ep.guid] = analysis;
          changed = true;
        }
      } catch (err) {
        Logger.log('Analyse fehlgeschlagen (' + ep.title + '): ' + err);
      }
    });
  });

  if (changed) {
    saveEpisodeAnalysis(pruneAnalysis(store));
  }
}

/**
 * Testlauf von Hand: analysiert die neueste Folge des ersten Eintrags aus
 * AD_DETECT_PODCASTS neu (auch wenn sie schon analysiert wurde) und
 * schreibt alles ins Protokoll.
 *
 * Im Apps-Script-Editor oben die Funktion "testAdDetection" auswählen und
 * auf "Ausführen" klicken, danach unten "Ausführungsprotokoll" ansehen.
 */
function testAdDetection() {
  var cfg = AD_DETECT_PODCASTS[0];
  var started = new Date().getTime();
  var episodes = fetchEpisodesForAnalysis(cfg.feed);

  if (episodes.length === 0) {
    Logger.log('Keine Episode im Feed gefunden.');
    return;
  }

  var ep = episodes[0];
  ep.structure = cfg.structure || '';
  Logger.log('Folge: ' + ep.title);
  Logger.log('Audio: ' + ep.audioUrl);

  var analysis = analyzeEpisode(ep, true);
  var seconds = Math.round((new Date().getTime() - started) / 100) / 10;

  if (!analysis) {
    Logger.log('Keine brauchbare Analyse - der Player benutzt weiter die festen Werte.');
    return;
  }

  Logger.log('Dauer des Laufs: ' + seconds + ' Sek.');
  Logger.log('Modell: ' + analysis.model);
  Logger.log('--- Werbeblöcke (werden übersprungen) ---');
  analysis.adRanges.forEach(function(r) {
    Logger.log('  ' + formatSecondsForLog(r[0]) + ' - ' + formatSecondsForLog(r[1]) +
      ' (' + Math.round(r[1] - r[0]) + ' Sek.)');
  });
  Logger.log('--- Themen ---');
  analysis.chapters.forEach(function(c) {
    Logger.log('  ' + formatSecondsForLog(c.start) + '  ' + c.title);
  });

  // Ergebnis gleich speichern, damit die App es sofort benutzen kann
  var store = loadEpisodeAnalysis();
  store[ep.guid] = analysis;
  saveEpisodeAnalysis(pruneAnalysis(store));
  Logger.log('Gespeichert. Die App benutzt die Werte beim nächsten Laden (ggf. bis zu 10 Min. Cache).');
}

function formatSecondsForLog(totalSeconds) {
  var t = Math.round(totalSeconds);
  var m = Math.floor(t / 60);
  var sec = t % 60;
  return m + ':' + (sec < 10 ? '0' : '') + sec;
}

// Liest einen Feed und gibt die Episoden (neueste zuerst) in der Form
// zurück, die die Analyse braucht.
function fetchEpisodesForAnalysis(feedUrl) {
  var resp = UrlFetchApp.fetch(feedUrl, { muteHttpExceptions: true, followRedirects: true });
  if (resp.getResponseCode() >= 400) throw new Error('HTTP ' + resp.getResponseCode());

  var channel = XmlService.parse(resp.getContentText()).getRootElement().getChild('channel');
  if (!channel) throw new Error('Kein <channel> im Feed');

  var itunesNs = XmlService.getNamespace('itunes', 'http://www.itunes.com/dtds/podcast-1.0.dtd');
  var items = channel.getChildren('item');
  var out = [];

  for (var i = 0; i < items.length && out.length < 5; i++) {
    var item = items[i];
    var enclosure = item.getChild('enclosure');
    var audioUrl = enclosure && enclosure.getAttribute('url') ? enclosure.getAttribute('url').getValue() : null;
    if (!audioUrl) continue;

    var guidEl = item.getChild('guid');
    out.push({
      guid: guidEl ? guidEl.getText() : audioUrl,
      title: getText(item, 'title'),
      audioUrl: audioUrl,
      durationSeconds: parseDurationToSeconds(getItunesText(item, itunesNs, 'duration'))
    });
  }
  return out;
}

/**
 * Analysiert eine einzelne Folge. Gibt null zurück, wenn das Ergebnis
 * unplausibel ist - dann bleibt es bei den festen Werten im Frontend.
 */
function analyzeEpisode(ep, verbose) {
  var audioResp = UrlFetchApp.fetch(ep.audioUrl, { muteHttpExceptions: true, followRedirects: true });
  if (audioResp.getResponseCode() >= 400) throw new Error('Audio HTTP ' + audioResp.getResponseCode());

  var blob = audioResp.getBlob();
  var sizeMb = blob.getBytes().length / (1024 * 1024);
  if (verbose) Logger.log('Audio geladen: ' + Math.round(sizeMb * 10) / 10 + ' MB');
  if (sizeMb > AD_DETECT_MAX_AUDIO_MB) throw new Error('Audio zu gross: ' + Math.round(sizeMb) + ' MB');

  var segments = transcribeWithOpenRouter(blob, AD_DETECT_STT_MODEL, verbose);
  var usedModel = AD_DETECT_STT_MODEL;

  if (segments.length === 0) {
    if (verbose) Logger.log('Keine Zeitstempel vom Turbo-Modell - versuche ' + AD_DETECT_STT_FALLBACK);
    segments = transcribeWithOpenRouter(blob, AD_DETECT_STT_FALLBACK, verbose);
    usedModel = AD_DETECT_STT_FALLBACK;
  }
  if (segments.length === 0) throw new Error('Transkription ohne Zeitstempel');

  var duration = ep.durationSeconds || segments[segments.length - 1].end;
  var found = findAdsAndChapters(segments, ep.structure || '', verbose);

  var adRanges = normalizeRangeList(found.ads, duration);
  var chapters = found.chapters;

  // Plausibilitätsprüfung: bleibt genug redaktioneller Inhalt übrig?
  var adSeconds = 0;
  adRanges.forEach(function(r) { adSeconds += (r[1] - r[0]); });
  if (duration - adSeconds < AD_DETECT_MIN_CONTENT) {
    Logger.log('Analyse verworfen: nur ' + Math.round(duration - adSeconds) + ' Sek. Inhalt übrig');
    return null;
  }

  chapters = fixChapters(chapters, adRanges, duration);

  return {
    adRanges: adRanges,
    chapters: chapters,
    durationSeconds: Math.round(duration),
    model: usedModel,
    detectedAt: new Date().toISOString()
  };
}

/**
 * Schickt die Audiodatei an den Transkriptions-Endpunkt von OpenRouter
 * und gibt die Abschnitte mit Zeitstempeln zurück.
 */
function transcribeWithOpenRouter(blob, model, verbose) {
  var apiKey = getOpenRouterKey();
  var payload = {
    model: model,
    input_audio: {
      data: Utilities.base64Encode(blob.getBytes()),
      format: 'mp3'
    },
    response_format: 'verbose_json',
    timestamp_granularities: ['segment', 'word']
  };

  var resp = UrlFetchApp.fetch('https://openrouter.ai/api/v1/audio/transcriptions', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + apiKey },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  if (resp.getResponseCode() >= 400) {
    throw new Error('OpenRouter (Transkription) HTTP ' + resp.getResponseCode() + ': ' +
      resp.getContentText().substring(0, 300));
  }

  var data = JSON.parse(resp.getContentText());
  var body = data.verbose_json || data.transcription || data;
  var raw = body.segments || [];
  var words = body.words || [];

  // Die Abschnitte von Whisper sind oft 15-20 Sekunden lang. Auf so grobe
  // Zeilen lässt sich eine Werbegrenze nur ungenau legen. Wenn Wort-Zeiten
  // mitgeliefert werden, bauen wir daraus feinere Zeilen (max. 8 Sek.).
  if (words.length > 0) {
    var fine = buildLinesFromWords(words);
    if (fine.length > 0) {
      if (verbose) Logger.log('Transkript: ' + fine.length + ' feine Zeilen aus ' +
        words.length + ' Wörtern (' + model + ')');
      return fine;
    }
  }

  var segments = [];
  raw.forEach(function(seg) {
    var start = typeof seg.start === 'number' ? seg.start : parseFloat(seg.start);
    var end = typeof seg.end === 'number' ? seg.end : parseFloat(seg.end);
    var text = (seg.text || '').trim();
    if (isNaN(start) || !text) return;
    segments.push({ start: start, end: isNaN(end) ? start : end, text: text });
  });

  if (verbose) Logger.log('Transkript: ' + segments.length + ' Abschnitte (' + model + ')');
  return segments;
}

// Gruppiert einzelne Wörter zu Zeilen von höchstens LINE_MAX_SECONDS bzw.
// LINE_MAX_WORDS - bevorzugt wird am Satzende getrennt.
var LINE_MAX_SECONDS = 8;
var LINE_MAX_WORDS = 22;

function buildLinesFromWords(words) {
  var lines = [];
  var current = null;

  words.forEach(function(w) {
    var start = typeof w.start === 'number' ? w.start : parseFloat(w.start);
    var end = typeof w.end === 'number' ? w.end : parseFloat(w.end);
    var text = (w.word || w.text || '').trim();
    if (isNaN(start) || !text) return;
    if (isNaN(end)) end = start;

    if (!current) {
      current = { start: start, end: end, text: text, count: 1 };
      return;
    }

    current.text += (text.charAt(0) === ',' || text.charAt(0) === '.' ? '' : ' ') + text;
    current.end = end;
    current.count++;

    var longEnough = (current.end - current.start) >= LINE_MAX_SECONDS || current.count >= LINE_MAX_WORDS;
    var sentenceEnd = /[.!?]$/.test(text);
    if (longEnough || (sentenceEnd && (current.end - current.start) >= 3)) {
      lines.push({ start: current.start, end: current.end, text: current.text });
      current = null;
    }
  });

  if (current) lines.push({ start: current.start, end: current.end, text: current.text });
  return lines;
}

/**
 * Lässt ein günstiges Textmodell im Transkript die Werbeblöcke und die
 * Themen benennen - und zwar über ZEILENNUMMERN. Die Sekunden setzen wir
 * anschliessend selbst aus dem Transkript ein, damit sie exakt sind.
 */
function findAdsAndChapters(segments, structureHint, verbose) {
  var apiKey = getOpenRouterKey();

  var lines = segments.map(function(seg, idx) {
    return '[' + idx + '] ' + Math.round(seg.start) + 's: ' + seg.text;
  }).join('\n');

  var prompt =
    'Das ist das Transkript einer deutschen Podcast-Folge (Wirtschafts-Briefing). ' +
    'Jede Zeile hat die Form "[Nummer] Sekunde: Text".\n\n' +
    (structureHint ? 'Aufbau dieser Sendung: ' + structureHint + '\n\n' : '') +
    'Aufgabe 1 - Werbung: Finde ALLE Werbeblöcke und gib jeweils die erste und die ' +
    'letzte Zeile des Blocks an. Als Werbung gilt:\n' +
    '- jeder Sponsorenhinweis, auch kurze ("präsentiert von", "unterstützt von", ' +
    '"in Zusammenarbeit mit", "Werbung", "Anzeige")\n' +
    '- jeder beworbene Anbieter samt Produktbeschreibung, Rabattcode oder Aufruf wie ' +
    '"jetzt testen", "mehr unter ..."\n' +
    '- Eigenwerbung: Abo-, Newsletter- und App-Hinweise, Empfehlungen anderer Podcasts, ' +
    'Spendenaufrufe\n' +
    '- der Abspann am Schluss, sobald er zu solchen Hinweisen übergeht\n' +
    'KEINE Werbung sind: die Vorstellung der Themen am Anfang, die Begrüssung und ' +
    'Verabschiedung des Moderators sowie normale journalistische Berichte über Firmen.\n' +
    'Setze die Grenzen so eng wie möglich: die erste Zeile des Blocks ist die erste ' +
    'Zeile, die zur Werbung gehört, die letzte Zeile die letzte Werbezeile - die ' +
    'darauffolgende Zeile muss wieder redaktioneller Inhalt sein.\n\n' +
    'Aufgabe 2 - Themen: Gliedere den redaktionellen Teil in 3 bis 10 Themen. Gib für ' +
    'jedes Thema die Zeilennummer an, bei der es beginnt, und einen kurzen deutschen ' +
    'Titel (höchstens 40 Zeichen, keine Anführungszeichen). Ein Thema darf NIE in einem ' +
    'Werbeblock beginnen. Die Themenvorstellung am Anfang ist kein eigenes Thema.\n\n' +
    'Antworte AUSSCHLIESSLICH mit diesem JSON, ohne Markdown und ohne weiteren Text:\n' +
    '{"ads":[{"von":0,"bis":4}],"themen":[{"zeile":5,"titel":"Zollstreit mit China"}]}\n\n' +
    'Transkript:\n' + lines;

  var resp = UrlFetchApp.fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + apiKey },
    payload: JSON.stringify({
      model: AD_DETECT_TEXT_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0
    }),
    muteHttpExceptions: true
  });

  if (resp.getResponseCode() >= 400) {
    throw new Error('OpenRouter (Analyse) HTTP ' + resp.getResponseCode() + ': ' +
      resp.getContentText().substring(0, 300));
  }

  var data = JSON.parse(resp.getContentText());
  var text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!text) throw new Error('Keine Antwort vom Analyse-Modell');

  var parsed = JSON.parse(text.replace(/```json/gi, '').replace(/```/g, '').trim());
  if (verbose) Logger.log('Antwort des Analyse-Modells: ' + JSON.stringify(parsed));

  var ads = [];
  (parsed.ads || []).forEach(function(a) {
    var from = segments[a.von];
    var to = segments[a.bis !== undefined ? a.bis : a.von];
    if (!from || !to) return;
    // Werbeblock minimal weiter fassen, damit kein Werbesatz durchrutscht
    ads.push([Math.max(0, from.start - AD_PAD_BEFORE), to.end + AD_PAD_AFTER]);
  });

  var chapters = [];
  (parsed.themen || []).forEach(function(c) {
    var seg = segments[c.zeile];
    if (!seg || !c.titel) return;
    chapters.push({ start: Math.max(0, seg.start - AD_PAD_BEFORE), title: String(c.titel).substring(0, 60) });
  });
  chapters.sort(function(a, b) { return a.start - b.start; });

  return { ads: ads, chapters: chapters };
}

/**
 * Räumt die Themenliste auf:
 *  - ein Thema, das in einem Werbeblock beginnt, rutscht ans Ende des Blocks
 *  - Themen werden sortiert, zu dicht beieinander liegende zusammengelegt
 *  - beginnt das erste Thema deutlich nach dem Anfang des hörbaren Teils,
 *    kommt davor ein Eintrag "Themenüberblick" (die Vorschau am Anfang)
 */
function fixChapters(chapters, adRanges, duration) {
  var firstContent = duration;
  var cursor = 0;
  adRanges.forEach(function(r) {
    if (r[0] > cursor && firstContent === duration) firstContent = cursor;
    cursor = Math.max(cursor, r[1]);
  });
  if (firstContent === duration) firstContent = cursor < duration ? cursor : 0;

  var moved = chapters.map(function(c) {
    var start = c.start;
    adRanges.forEach(function(r) {
      if (start >= r[0] - 0.5 && start < r[1]) start = r[1] + 0.1;
    });
    return { start: Math.min(start, duration), title: c.title };
  }).sort(function(a, b) { return a.start - b.start; });

  var cleaned = [];
  moved.forEach(function(c) {
    var last = cleaned[cleaned.length - 1];
    if (last && c.start - last.start < 5) return; // zu dicht beieinander
    cleaned.push(c);
  });

  if (cleaned.length > 0 && cleaned[0].start > firstContent + 15) {
    cleaned.unshift({ start: firstContent, title: 'Themenüberblick' });
  }

  return cleaned.map(function(c) {
    return { start: Math.round(c.start * 10) / 10, title: c.title };
  });
}

// Bereiche sortieren, auf [0, Dauer] begrenzen und Überlappendes zusammenfassen.
function normalizeRangeList(ranges, duration) {
  var cleaned = [];
  (ranges || []).forEach(function(r) {
    var start = Math.max(0, Math.min(r[0], duration));
    var end = Math.max(0, Math.min(r[1], duration));
    if (end - start > 1) cleaned.push([start, end]);
  });
  cleaned.sort(function(a, b) { return a[0] - b[0]; });

  var merged = [];
  cleaned.forEach(function(r) {
    var last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + 1) {
      last[1] = Math.max(last[1], r[1]);
    } else {
      merged.push([r[0], r[1]]);
    }
  });
  return merged.map(function(r) { return [Math.round(r[0] * 10) / 10, Math.round(r[1] * 10) / 10]; });
}

function getOpenRouterKey() {
  var props = PropertiesService.getScriptProperties();
  var apiKey = props.getProperty('OPENROUTER_API_KEY') || props.getProperty('OPENROUTER_KEY');
  if (!apiKey) throw new Error('Kein OpenRouter API-Key in den Script Properties (OPENROUTER_API_KEY)');
  return apiKey;
}

// Hängt gespeicherte Analysen an die Episoden eines Feeds an (doGet).
function attachAdMarks(episodes) {
  var store;
  try {
    store = loadEpisodeAnalysis();
  } catch (err) {
    return;
  }
  episodes.forEach(function(ep) {
    var analysis = store[ep.guid];
    if (!analysis) return;
    ep.adRanges = analysis.adRanges;
    ep.chapters = analysis.chapters;
  });
}

function loadEpisodeAnalysis() {
  var stored = loadPropertyChunked(AD_DETECT_PROP_KEY);
  if (!stored) return {};
  try {
    return JSON.parse(stored) || {};
  } catch (err) {
    return {};
  }
}

function saveEpisodeAnalysis(store) {
  savePropertyChunked(AD_DETECT_PROP_KEY, JSON.stringify(store));
}

// Nur die zuletzt analysierten Folgen behalten (Speicherplatz begrenzt).
function pruneAnalysis(store) {
  var keys = Object.keys(store);
  if (keys.length <= AD_DETECT_KEEP) return store;
  keys.sort(function(a, b) {
    return (store[b].detectedAt || '').localeCompare(store[a].detectedAt || '');
  });
  var kept = {};
  keys.slice(0, AD_DETECT_KEEP).forEach(function(k) { kept[k] = store[k]; });
  return kept;
}
