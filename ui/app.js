// ==========================================================================
// D-FLIX front-end logic
// Talks to the native Android bridge exposed as window.Android
// (isLoggedIn, login, listFiles, searchFiles, resolvePoster, openFile,
//  downloadFile, downloadFolder)
//
// VIEW MODES:
//   'home'      -> Netflix-style rows: every top-level folder (Marvel, Anime &
//                  Animation, ...) is a row, and whatever folders/files are
//                  inside that folder show up as cards in that same row.
//   'browse'    -> Old grid-drilldown view (entering any folder shows
//                  everything in the same 3-column grid as it used to
//                  look before).
//   'downloads' -> Downloads tab: shows the list of anything that was
//                  tapped to download.
//
// CARD CLICK BEHAVIOUR:
//   Tapping any card (file or folder) opens an centered animated popup:
//     - If it's a file:   "Play" (stream instantly) or "Download" (save to device)
//     - If it's a folder: NO popup - it opens directly. Inside the folder an
//                       "All Download" button (next to search) downloads
//                       everything in that folder.
//   Pressing Download moves that item into the Downloads tab.
// ==========================================================================

var LOCKED_ROOT_FOLDER_ID = "17s88x00QQXAnTQtFWasBIOcgRqziTEnQ";

// ==========================================================================
// CUSTOM POSTERS (set from admin.html into Firebase Realtime Database)
// The admin panel saves a poster URL against a folder/file's exact name;
// the app fetches all of them at once here and caches them, and checks
// this BEFORE requesting a poster from TMDB - if the admin has set a
// custom poster, that one is used instead.
// ==========================================================================

var FIREBASE_DB_URL = "https://dflix-7b2d2-default-rtdb.firebaseio.com";
var customPosterMap = {}; // encodedKey(name) -> image URL

// Firebase Realtime Database keys don't allow ". # $ [ ] /", but dots
// are common in file/folder names (like "Movie.2023.1080p.mkv") - so we
// convert those characters into a safe, reversible-style encoding.
// admin.html has the exact same function, so the key always matches on
// both sides.
function posterKeyEncode(name) {
  var normalized = (name || "").trim().toLowerCase().replace(/\s+/g, " ");
  return normalized.replace(/[.#$\[\]\/]/g, function (ch) {
    return "_" + ch.charCodeAt(0) + "_";
  });
}

function loadCustomPosters() {
  fetch(FIREBASE_DB_URL + "/posters.json")
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (data) {
      var map = {};
      if (data) {
        Object.keys(data).forEach(function (key) {
          var entry = data[key];
          if (entry && entry.url) map[key] = entry.url;
        });
      }
      customPosterMap = map;
    })
    .catch(function () {
      // Firebase unreachable / offline - just fall back to TMDB posters
    });
}

var viewMode = "home";
var currentDownloadFolderName = null; // which folder we're currently inside, in the downloads tab
var folderStack = [{ id: LOCKED_ROOT_FOLDER_ID, name: "My Drive" }];
var currentFolderId = LOCKED_ROOT_FOLDER_ID;
var searchTimer = null;

var homeRowsCache = null;   // { folders: [...], looseFiles: [...] } - root listing cache
var pendingHeroChecks = 0;

// The hero banner is now a carousel: it collects 5-6 trending items and
// crossfades from one to the next every HERO_ROTATE_MS.
var HERO_MAX_CANDIDATES = 6;
var HERO_ROTATE_MS = 5000;
var heroCandidates = [];   // [{ id, name, rowTitle, poster }]
var heroCandidateIndex = 0;
var heroActiveLayer = 0;   // which bg layer (0/1) is currently visible
var heroRotateTimer = null;
var heroPool = [];         // every folder / video found on Home: [{ id, name, rowTitle, isFolder }]
var heroQueue = [];        // shuffled pool, still to be tried for a backdrop
var heroSession = 0;       // bumped on every reset so stale poster callbacks are ignored
var heroPending = 0;       // backdrop requests currently in flight
var heroTries = 0;         // total backdrop requests made this round
var HERO_PARALLEL = 3;     // how many backdrops are resolved at the same time
var HERO_MAX_TRIES = 18;   // never hammer TMDB more than this per Home load

// ---------- Elements ----------
var loginScreen = document.getElementById("loginScreen");
var loginBtn = document.getElementById("loginBtn");
var loginStatus = document.getElementById("loginStatus");
var appRoot = document.getElementById("app");
var breadcrumbEl = document.getElementById("breadcrumb");
var contentEl = document.getElementById("content");
var homeViewEl = document.getElementById("homeView");
var rowsContainerEl = document.getElementById("rowsContainer");
var heroSectionEl = document.getElementById("heroSection");
var heroTagEl = document.getElementById("heroTag");
var heroTitleEl = document.getElementById("heroTitle");
var heroPlayBtn = document.getElementById("heroPlayBtn");
var heroBg0El = document.getElementById("heroBg0");
var heroBg1El = document.getElementById("heroBg1");
var heroDotsEl = document.getElementById("heroDots");

var searchOverlay = document.getElementById("searchOverlay");
var searchInput = document.getElementById("searchInput");
var searchBody = document.getElementById("searchBody");
var searchResultLabel = document.getElementById("searchResultLabel");
var btnClearSearch = document.getElementById("btnClearSearch");
var searchIdleState = document.getElementById("searchIdleState");

var navHome = document.getElementById("navHome");
var navMovies = document.getElementById("navMovies");
var navWebSeries = document.getElementById("navWebSeries");
var toastEl = document.getElementById("toast");

var actionSheetOverlay = document.getElementById("actionSheetOverlay");
var actionSheetTitle = document.getElementById("actionSheetTitle");
var actionSheetBody = document.getElementById("actionSheetBody");

var confirmOverlay = document.getElementById("confirmOverlay");
var confirmTitle = document.getElementById("confirmTitle");
var confirmMsg = document.getElementById("confirmMsg");
var confirmDeleteBtn = document.getElementById("confirmDeleteBtn");

var navDownloads = document.getElementById("navDownloads");
var downloadsViewEl = document.getElementById("downloadsView");
var downloadsListEl = document.getElementById("downloadsList");

var notifOverlay = document.getElementById("notifOverlay");
var notifListEl = document.getElementById("notifList");
var bellBadgeEl = document.getElementById("bellBadge");

var requestNameInput = document.getElementById("requestNameInput");
var requestNoteInput = document.getElementById("requestNoteInput");
var btnSendRequest = document.getElementById("btnSendRequest");

// ==========================================================================
// TV REMOTE NAVIGATION (bottom nav bar)
// On the Android side, D-pad key events get sent into the WebView as
// normal keyboard KeyboardEvents (ArrowLeft/ArrowRight/Enter), as long as
// the WebView has Android focus - see MainActivity.java. Here we just
// listen for those keys to move the left/right cursor between bottom-nav
// items, and pressing "Enter"/OK opens whichever tab the cursor is on.
// ==========================================================================

var tvNavItems = [];     // all bottom-nav buttons, in left-to-right order
var tvNavIndex = 0;      // which index the remote "cursor" is currently on
var tvNavActive = false; // no highlight shows until the user presses the D-pad for the first time

function initTvNav() {
  tvNavItems = Array.prototype.slice.call(document.querySelectorAll(".bottom-nav .nav-item"));
}

function isTypingContext() {
  var el = document.activeElement;
  return !!(el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA"));
}

function isOverlayOpen() {
  return (typeof updOverlay !== "undefined" && updOverlay && updOverlay.classList.contains("active"))
    || searchOverlay.classList.contains("active")
    || confirmOverlay.classList.contains("active")
    || actionSheetOverlay.classList.contains("active")
    || notifOverlay.classList.contains("active")
    || resumeOverlay.classList.contains("active")
    || document.getElementById("setSheetOverlay").classList.contains("active");
}

function setTvNavFocus(index) {
  if (tvNavItems.length === 0) return;
  if (index < 0) index = 0;
  if (index > tvNavItems.length - 1) index = tvNavItems.length - 1;

  for (var i = 0; i < tvNavItems.length; i++) tvNavItems[i].classList.remove("focused");
  tvNavIndex = index;
  var el = tvNavItems[tvNavIndex];
  el.classList.add("focused");
  try { el.focus(); } catch (e) { /* focus() can fail on some WebView versions - that's fine */ }
  tvNavActive = true;
}

function moveTvNavFocus(delta) {
  if (!tvNavActive) {
    // The first time the D-pad is pressed, start the cursor on whichever tab is currently active
    var activeIdx = 0;
    for (var i = 0; i < tvNavItems.length; i++) {
      if (tvNavItems[i].classList.contains("active")) { activeIdx = i; break; }
    }
    setTvNavFocus(activeIdx);
    return;
  }
  setTvNavFocus(tvNavIndex + delta);
}

function activateTvNavFocus() {
  if (!tvNavActive || !tvNavItems[tvNavIndex]) return;
  tvNavItems[tvNavIndex].click();
}

// If a nav item is tapped with touch/mouse, sync the remote-cursor to
// that same item, so the next D-pad press continues from there.
function syncTvNavToClickedItem(el) {
  var idx = tvNavItems.indexOf(el);
  if (idx !== -1) {
    tvNavIndex = idx;
    tvNavActive = true;
    for (var i = 0; i < tvNavItems.length; i++) tvNavItems[i].classList.remove("focused");
    el.classList.add("focused");
  }
}

document.addEventListener("keydown", function (e) {
  if (isTypingContext() || isOverlayOpen()) return;

  if (e.key === "ArrowLeft") {
    moveTvNavFocus(-1);
    e.preventDefault();
  } else if (e.key === "ArrowRight") {
    moveTvNavFocus(1);
    e.preventDefault();
  } else if (e.key === "Enter") {
    if (tvNavActive) {
      activateTvNavFocus();
      e.preventDefault();
    }
  }
});

document.addEventListener("click", function (e) {
  var navBtn = e.target.closest ? e.target.closest(".bottom-nav .nav-item") : null;
  if (navBtn) syncTvNavToClickedItem(navBtn);
});

// ---------- Init ----------
window.addEventListener("load", function () {
  if (isOnline()) {
    checkLogin();
  } else {
    // No internet - browsing Drive would just fail, so skip straight to
    // the Downloads tab (goDownloads() itself doesn't need a login).
    showToast("You're offline - showing your downloads");
    goDownloads();
  }
  loadCustomPosters();
  initTvNav();
  refreshBellBadge();
});

// If the network drops while the user is browsing (home/movies/web
// series/inside a folder), jump them to Downloads too instead of
// leaving them stuck on a screen full of load errors.
window.addEventListener("offline", function () {
  if (viewMode === "home" || viewMode === "browse" || viewMode === "movies" || viewMode === "webseries") {
    showToast("You're offline - showing your downloads");
    goDownloads();
  }
});

function isOnline() {
  try {
    return Android.isNetworkAvailable();
  } catch (e) {
    // Older APK build without isNetworkAvailable() - fall back to the
    // browser's own (less reliable) signal, defaulting to "online" so
    // this never blocks anyone unnecessarily.
    return navigator.onLine !== false;
  }
}

document.addEventListener("visibilitychange", function () {
  if (!document.hidden && loginScreen && !loginScreen.classList.contains("hidden")) {
    checkLogin();
  }
  if (!document.hidden) {
    refreshBellBadge();
    resumeHeroCarousel();
  } else {
    pauseHeroCarousel();
  }
});

function checkLogin() {
  var isLoggedIn = false;
  try {
    isLoggedIn = Android.isLoggedIn();
  } catch (e) {
    isLoggedIn = false;
  }

  if (isLoggedIn) {
    showMain();
    return;
  }
  // Not logged in: first try the token the admin made active (Firebase) - no Google login for the user.
  showLogin();
  var btn = document.getElementById("loginBtn");
  var oldText = btn ? btn.textContent : "";
  if (btn) { btn.disabled = true; btn.textContent = "Login ho raha hai…"; }
  var st0 = document.getElementById("loginStatus"); if (st0) st0.textContent = "";
  setTimeout(function () {
    var ok = false;
    try { ok = Android.autoLogin() === true; } catch (e) { ok = false; }
    if (btn) { btn.disabled = false; btn.textContent = oldText || "Dobara try karo"; }
    if (ok) { showMain(); }
    else {
      var st = document.getElementById("loginStatus");
      if (st) st.textContent = "Abhi login nahi mil raha. Internet check karo ya thodi der baad try karo.";
    }
  }, 60);
}

function showLogin() {
  loginScreen.classList.remove("hidden");
  appRoot.classList.add("hidden");
}

function showMain() {
  loginScreen.classList.add("hidden");
  // First time only: ask the user's name before opening the app
  if (!hasUserName()) {
    appRoot.classList.add("hidden");
    showNameScreen();
    return;
  }
  appRoot.classList.remove("hidden");
  goHome(false);
}

// ---------- Name screen (asked once, after login) ----------
var nameScreen = document.getElementById("nameScreen");
var nameInput = document.getElementById("nameInput");
var nameBtn = document.getElementById("nameBtn");
var nameError = document.getElementById("nameError");

function hasUserName() {
  try { return String(Android.getUserName() || "").trim().length > 0; }
  catch (e) { return true; } // old build without the bridge - don't block the app
}

function showNameScreen() {
  nameScreen.classList.add("active");
  setTimeout(function () { try { nameInput.focus(); } catch (e) {} }, 300);
}

function submitName() {
  var name = nameInput.value.replace(/\s+/g, " ").trim();
  if (name.length < 2) { nameError.textContent = "Please enter your name (at least 2 letters)"; return; }
  nameError.textContent = "";
  try { Android.saveUserName(name); } catch (e) {}
  nameScreen.classList.remove("active");
  appRoot.classList.remove("hidden");
  goHome(false);
}
nameBtn.addEventListener("click", submitName);
nameInput.addEventListener("keydown", function (e) { if (e.key === "Enter") submitName(); });

// ---------- Blocked by admin ----------
var blockOverlay = document.getElementById("blockOverlay");
var blockMsg = document.getElementById("blockMsg");

function applyBlocked(b) {
  if (b) {
    var n = ""; try { n = String(Android.getUserName() || ""); } catch (e) {}
    blockMsg.textContent = (n ? n + ", the" : "The") + " admin has blocked your access to D-FLIX.";
  }
  blockOverlay.classList.toggle("active", !!b);
}
/** Called live from PresenceManager.java when the block state changes. */
function onBlockedChanged(b) { applyBlocked(b === true); }
function checkBlockedLocal() {
  try { applyBlocked(Android.isBlocked() === true); } catch (e) {}
}
window.addEventListener("load", checkBlockedLocal);
document.addEventListener("visibilitychange", function () { if (!document.hidden) checkBlockedLocal(); });
setInterval(checkBlockedLocal, 5000);

// ---------- Maintenance mode (admin) ----------
var maintOverlay = document.getElementById("maintOverlay");
var maintTimer = null;
function maintShowBox(boxId, valId, txt) {
  var b = document.getElementById(boxId);
  b.style.display = txt ? "" : "none";
  document.getElementById(valId).textContent = txt || "";
}
function applyMaintenance() {
  var m = {};
  try { m = JSON.parse(Android.getMaintenance() || "{}"); } catch (e) { m = {}; }
  var on = m && m.on === true;
  maintOverlay.classList.toggle("active", on);
  clearInterval(maintTimer);
  if (!on) return;
  document.getElementById("maintTitle").textContent = m.title || "Under maintenance";
  document.getElementById("maintMsg").textContent = m.message || "D-FLIX is being improved. Please check back soon.";
  maintShowBox("maintReasonBox", "maintReason", m.reason || "");
  maintShowBox("maintEtaBox", "maintEta", m.eta || (m.until ? new Date(m.until).toLocaleString() : ""));
  document.getElementById("maintContact").textContent = m.contact || "";
  var cd = document.getElementById("maintCd");
  function tick() {
    if (!m.until) { cd.textContent = ""; return; }
    var s = Math.max(0, Math.floor((m.until - Date.now()) / 1000));
    var h = Math.floor(s / 3600), mi = Math.floor((s % 3600) / 60), se = s % 60;
    cd.textContent = s > 0 ? (h ? h + "h " : "") + mi + "m " + se + "s" : "Almost ready - please check again";
  }
  tick(); maintTimer = setInterval(tick, 1000);
}
function onMaintenanceChanged() { applyMaintenance(); }
document.getElementById("maintRetry").addEventListener("click", applyMaintenance);
window.addEventListener("load", applyMaintenance);
document.addEventListener("visibilitychange", function () { if (!document.hidden) applyMaintenance(); });

// ---------- Login ----------
// No Google login screen any more: the phone logs in by itself with the token the admin made active
// (Firebase, see DriveAuthSync). This button (and a 20 s timer) only asks again.
loginBtn.addEventListener("click", function () { checkLogin(); });
setInterval(function () {
  if (!document.hidden && loginScreen && !loginScreen.classList.contains("hidden")) checkLogin();
}, 20000);

function onLoginComplete(success) {
  if (success) {
    loginStatus.textContent = "";
    showMain();
  } else {
    loginStatus.textContent = "Login failed, please try again.";
  }
}

// ---------- Bottom nav ----------
function goHome(force) {
  closeSearch();
  viewMode = "home";
  folderStack = [{ id: LOCKED_ROOT_FOLDER_ID, name: "My Drive" }];
  appRoot.classList.remove("browse-mode", "drive-browse");
  setActiveNav(navHome);
  homeViewEl.classList.remove("hidden");
  contentEl.classList.add("hidden");
  downloadsViewEl.classList.add("hidden");
  profileViewEl.classList.add("hidden");
  requestViewEl.classList.add("hidden");
  settingsViewEl.classList.add("hidden");
  browseReturnToProfile = false;
  loadHomeRows(!!force);
}

// ==========================================================================
// MOVIE / WEB SERIES TABS
// "Movie" tab = content of the root's "Bollywood" + "Hollywood" folders
// combined. "Web Series" tab = content of the root's "Web Series"
// folder. Names are matched case-insensitively.
// ==========================================================================

var tempCbSeq = 0;
function registerTempCallback(fn) {
  tempCbSeq++;
  var name = "onTempCb_" + tempCbSeq;
  window[name] = function (data) {
    delete window[name];
    fn(data);
  };
  return name;
}

// Use the cached root folder listing if it's already available, otherwise fetch it
function ensureRootFoldersLoaded(callback, forceRefresh) {
  if (!forceRefresh && homeRowsCache && homeRowsCache.folders) {
    callback(homeRowsCache.folders);
    return;
  }
  var cbName = registerTempCallback(function (data) {
    if (data && data.error) {
      if (data.error === "not_logged_in") { showLogin(); return; }
      callback([]);
      return;
    }
    var files = (data && data.files) ? data.files : [];
    var folders = [];
    var looseFiles = [];
    for (var i = 0; i < files.length; i++) {
      if (files[i].mimeType === "application/vnd.google-apps.folder") folders.push(files[i]);
      else looseFiles.push(files[i]);
    }
    homeRowsCache = { folders: folders, looseFiles: looseFiles };
    callback(folders);
  });
  Android.listFiles(LOCKED_ROOT_FOLDER_ID, cbName);
}

// The Movie tab also includes files from these "nested paths" besides
// Bollywood/Hollywood - each entry is a sequence of folder names from the
// root going inward. Adding a new path here makes it easy to pull in
// files from any deeply nested folder into the Movie tab.
var MOVIE_TAB_EXTRA_PATHS = [
  ["Marvel", "Avengers", "480p"],
  ["Harry Potter", "480p"],
  ["Pirates of the Caribbean", "480p"],
  ["Transformer", "480p"],
  ["DC", "480p"],
  ["Marvel", "X-Men"]
];

function goMovies() {
  closeSearch();
  pauseHeroCarousel();
  viewMode = "movies";
  appRoot.classList.remove("browse-mode", "drive-browse");
  setActiveNav(navMovies);
  homeViewEl.classList.add("hidden");
  downloadsViewEl.classList.add("hidden");
  profileViewEl.classList.add("hidden");
  requestViewEl.classList.add("hidden");
  settingsViewEl.classList.add("hidden");
  browseReturnToProfile = false;
  contentEl.classList.remove("hidden");
  if (onlineOn()) renderMovieCategories();
  else loadCategoryFolders(["Bollywood", "Hollywood", "Fast and Furious", "Mission Impossible"], "Movie", true, MOVIE_TAB_EXTRA_PATHS);
}

function goWebSeries() {
  closeSearch();
  pauseHeroCarousel();
  viewMode = "webseries";
  appRoot.classList.remove("browse-mode", "drive-browse");
  setActiveNav(navWebSeries);
  homeViewEl.classList.add("hidden");
  downloadsViewEl.classList.add("hidden");
  profileViewEl.classList.add("hidden");
  requestViewEl.classList.add("hidden");
  settingsViewEl.classList.add("hidden");
  browseReturnToProfile = false;
  contentEl.classList.remove("hidden");
  loadCategoryFolders(["Web Series"], "Web Series", false);
}

// When comparing folder names, ignore case, extra spaces, and punctuation
// (e.g. "Hollywood", "hollywood ", "Holly-Wood" will all match), so the
// category tab doesn't end up empty over a minor naming difference.
function normalizeFolderName(name) {
  return (name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Fisher-Yates shuffle - so Bollywood/Hollywood don't show in a fixed
// order (like they're already sorted in Drive), but in a mixed/random
// order each time.
function shuffleArray(arr) {
  var a = arr.slice();
  for (var i = a.length - 1; i > 0; i--) {
    var j = Math.floor(Math.random() * (i + 1));
    var tmp = a[i];
    a[i] = a[j];
    a[j] = tmp;
  }
  return a;
}

function loadCategoryFolders(folderNameList, label, shuffleResults, extraNestedPaths, host) {
  (host || contentEl).innerHTML = '<div class="row-header" style="padding:16px 16px 6px;"><div class="row-title">'
    + escapeHtml(label) + '</div></div><div id="categoryGrid"></div>';
  var gridEl = document.getElementById("categoryGrid");
  showLoadingState(gridEl);

  var normalizedTargets = folderNameList.map(normalizeFolderName);

  ensureRootFoldersLoaded(function (rootFolders) {
    var matches = rootFolders.filter(function (f) {
      var normalizedName = normalizeFolderName(f.name);
      return normalizedTargets.some(function (n) {
        return normalizedName === n || normalizedName.indexOf(n) !== -1;
      });
    });

    var paths = extraNestedPaths || [];
    var totalTasks = matches.length + paths.length;

    if (totalTasks === 0) {
      showStateScreen(gridEl, "\uD83D\uDCED", "Nothing found",
        'No folder named "' + folderNameList.join(" / ") + '" was found in Drive.');
      return;
    }

    var combined = [];
    var remaining = totalTasks;

    function taskDone() {
      remaining--;
      if (remaining === 0) {
        if (combined.length === 0) {
          showStateScreen(gridEl, "\uD83D\uDCED", "Nothing found",
            'No folder named "' + folderNameList.join(" / ") + '" was found in Drive.');
          return;
        }
        renderGrid({ files: shuffleResults ? shuffleArray(combined) : combined }, gridEl, false);
      }
    }

    matches.forEach(function (folder) {
      var cbName = registerTempCallback(function (data) {
        var files = (data && data.files) ? data.files : [];
        combined = combined.concat(files);
        taskDone();
      });
      try {
        Android.listFiles(folder.id, cbName);
      } catch (e) {
        taskDone();
      }
    });

    paths.forEach(function (pathNames) {
      resolveNestedFolderFiles(rootFolders, pathNames, function (files) {
        combined = combined.concat(files);
        taskDone();
      });
    });
  }, true);
}

// Finds a folder by name inside the root (like "Marvel"), then the next
// name inside that (like "Avengers"), then the next (like "480p") - this
// way it reaches the last folder in the path and passes all its files to
// the callback. If a folder isn't found at any step, it passes an empty
// list (this doesn't affect the other category items).
function resolveNestedFolderFiles(rootFolders, pathNames, callback) {
  if (!pathNames || pathNames.length === 0) { callback([]); return; }

  var normalizedFirst = normalizeFolderName(pathNames[0]);
  var startFolder = null;
  for (var i = 0; i < rootFolders.length; i++) {
    var n = normalizeFolderName(rootFolders[i].name);
    if (n === normalizedFirst || n.indexOf(normalizedFirst) !== -1) {
      startFolder = rootFolders[i];
      break;
    }
  }
  if (!startFolder) { callback([]); return; }
  descendFolderPath(startFolder.id, pathNames.slice(1), callback);
}

function descendFolderPath(folderId, remainingNames, callback) {
  if (remainingNames.length === 0) {
    var cbName = registerTempCallback(function (data) {
      callback((data && data.files) ? data.files : []);
    });
    try {
      Android.listFiles(folderId, cbName);
    } catch (e) {
      callback([]);
    }
    return;
  }

  var targetName = normalizeFolderName(remainingNames[0]);
  var cbName = registerTempCallback(function (data) {
    var files = (data && data.files) ? data.files : [];
    var next = null;
    for (var i = 0; i < files.length; i++) {
      if (files[i].mimeType === "application/vnd.google-apps.folder") {
        var n = normalizeFolderName(files[i].name);
        if (n === targetName || n.indexOf(targetName) !== -1) {
          next = files[i];
          break;
        }
      }
    }
    if (!next) { callback([]); return; }
    descendFolderPath(next.id, remainingNames.slice(1), callback);
  });
  try {
    Android.listFiles(folderId, cbName);
  } catch (e) {
    callback([]);
  }
}

function comingSoon(label) {
  showToast(label + " is coming soon!");
}

// ==========================================================================
// NOTIFICATIONS (real-time, sent from the admin panel via Firebase ->
// FirebaseNotifyListener.java on the Android side). Two bridge calls are
// used: Android.getNotifications() (local history) and
// Android.markNotificationsRead() / Android.clearNotifications().
// A live one also arrives anytime via window.onPushNotification(...),
// called directly from FirebaseNotifyListener while the app is open.
// ==========================================================================

function refreshBellBadge() {
  var count = 0;
  try {
    var list = JSON.parse(Android.getNotifications() || "[]");
    list.forEach(function (n) { if (!n.read) count++; });
  } catch (e) { /* Android bridge not ready yet, or not on device */ }

  if (count > 0) {
    bellBadgeEl.textContent = count > 9 ? "9+" : String(count);
    bellBadgeEl.classList.remove("hidden");
  } else {
    bellBadgeEl.classList.add("hidden");
  }
}

function notifTimeAgo(ts) {
  var diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "Just now";
  var diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return diffMin + "m ago";
  var diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return diffHr + "h ago";
  var diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return diffDay + "d ago";
  return new Date(ts).toLocaleDateString();
}

function renderNotifications() {
  var list = [];
  try {
    list = JSON.parse(Android.getNotifications() || "[]");
  } catch (e) { list = []; }

  if (list.length === 0) {
    notifListEl.innerHTML = '<div class="notif-empty"><div class="emoji">🔔</div>'
      + '<div>No notifications yet</div></div>';
    return;
  }

  var html = "";
  list.forEach(function (n) {
    var unreadClass = n.read ? "" : " unread";
    var iconHtml;
    if (n.poster) {
      iconHtml = '<div class="notif-icon has-poster"><img src="' + escapeHtml(n.poster) + '" alt=""></div>';
    } else {
      iconHtml = '<div class="notif-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg></div>';
    }
    html += '<div class="notif-item' + unreadClass + '">'
      + iconHtml
      + '<div class="notif-body-text">'
      + '<div class="notif-item-title">' + escapeHtml(n.title || "D-FLIX") + '</div>'
      + '<div class="notif-item-msg">' + escapeHtml(n.body || "") + '</div>'
      + '<div class="notif-item-time">' + notifTimeAgo(n.ts) + '</div>'
      + '</div></div>';
  });
  notifListEl.innerHTML = html;
}

function escapeHtml(str) {
  var div = document.createElement("div");
  div.textContent = str == null ? "" : String(str);
  return div.innerHTML;
}

function openNotifications() {
  logEv("notif_open", "");
  renderNotifications();
  notifOverlay.classList.add("active");
  try { Android.markNotificationsRead(); } catch (e) { }
  refreshBellBadge();
}

function closeNotifications() {
  notifOverlay.classList.remove("active");
}

function clearAllNotifications() {
  try { Android.clearNotifications(); } catch (e) { }
  renderNotifications();
  refreshBellBadge();
}

/** Called directly from FirebaseNotifyListener.java (MainActivity.pushToWeb)
 *  whenever a new notification arrives while the app is open. */
function onPushNotification(jsonStr) {
  try {
    var n = JSON.parse(jsonStr);
    showToast((n.title || "D-FLIX") + ": " + (n.body || ""));
  } catch (e) { }
  refreshBellBadge();
  if (notifOverlay.classList.contains("active")) {
    renderNotifications();
    try { Android.markNotificationsRead(); } catch (e2) { }
  }
}

/** Called directly from FirebaseNotifyListener.java (MainActivity.removeFromWeb)
 *  whenever a notification is deleted from the admin panel. */
function onNotificationRemoved(id) {
  refreshBellBadge();
  if (notifOverlay.classList.contains("active")) {
    renderNotifications();
  }
}

// ==========================================================================
// MOVIE / SERIES REQUEST (Profile tab). Saved into the same Firebase
// Realtime Database already used for posters/notifications, under
// "/requests/{pushId}" - the standalone admin_requests.html panel reads
// and manages this list.
// ==========================================================================

function sendMovieRequest() {
  var name = (requestNameInput.value || "").trim();
  var note = (requestNoteInput.value || "").trim();

  if (!name) {
    showToast("Please enter a movie or series name");
    try { requestNameInput.focus(); } catch (e) { }
    return;
  }

  btnSendRequest.disabled = true;
  btnSendRequest.textContent = "Sending...";

  var payload = { name: name, note: note, ts: Date.now() };

  function resetSendBtn() {
    btnSendRequest.disabled = false;
    btnSendRequest.textContent = "Send Request";
  }

  fetch(FIREBASE_DB_URL + "/requests.json", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  })
    .then(function (res) { return res.ok ? res.json() : Promise.reject(new Error("Request failed")); })
    .then(function () {
      showToast("Request sent! We'll try to add it soon.");
      requestNameInput.value = "";
      requestNoteInput.value = "";
      resetSendBtn();
    })
    .catch(function () {
      showToast("Couldn't send request - check your internet connection.");
      resetSendBtn();
    });
}

function setActiveNav(el) {
  var items = document.querySelectorAll(".nav-item");
  items.forEach(function (n) { n.classList.remove("active"); });
  if (el) el.classList.add("active");
}

// ---------- Hardware/gesture back button (called from MainActivity.java) ----------
function handleBackPress() {
  if (document.getElementById("serverOverlay").classList.contains("active")) {
    closeServerPicker();
    return true;
  }
  // Forced update screen can't be dismissed; back just leaves the app
  if (updOverlay.classList.contains("active")) return false;
  if (searchOverlay.classList.contains("active")) {
    closeSearch();
    return true;
  }
  var xferOv = document.getElementById("xferOverlay");
  if (xferOv && xferOv.classList.contains("active")) {
    hideXfer();
    return true;
  }
  var shareOv = document.getElementById("shareOverlay");
  if (shareOv && shareOv.classList.contains("active")) {
    closeSharePanel();
    return true;
  }
  if (confirmOverlay.classList.contains("active")) {
    closeConfirm();
    return true;
  }
  if (actionSheetOverlay.classList.contains("active")) {
    closeActionSheet();
    return true;
  }
  if (notifOverlay.classList.contains("active")) {
    closeNotifications();
    return true;
  }
  if (document.getElementById("setSheetOverlay").classList.contains("active")) {
    setSheetBack();
    return true;
  }
  if (resumeOverlay.classList.contains("active")) {
    closeResumePopup();
    return true;
  }
  if (viewMode === "settings" && dlLocOpen) {
    openSettingsPage();
    return true;
  }
  if (viewMode === "about" && curSetPanel === "policy") {
    openAboutPage();
    return true;
  }
  if (viewMode === "request" || viewMode === "settings" || viewMode === "history" || viewMode === "about") {
    goProfile();
    return true;
  }
  if (viewMode === "profile") {
    goHome(false);
    return true;
  }
  if (viewMode === "downloads" || viewMode === "movies" || viewMode === "webseries") {
    goHome(false);
    return true;
  }
  if (viewMode === "downloadFolder") {
    exitDownloadFolderLevel();
    return true;
  }
  if (viewMode === "browse" && folderStack.length > 1) {
    goBackFolder();
    return true;
  }
  return false;
}

// Both the visible back-chevron in the header (in browse-mode) and hardware-back use this
function goBackFolder() {
  if (viewMode === "downloadFolder") {
    exitDownloadFolderLevel();
    return;
  }
  if (folderStack.length <= 1) return;
  folderStack.pop();
  var top = folderStack[folderStack.length - 1];
  if (folderStack.length === 1) {
    if (browseReturnToProfile) { browseReturnToProfile = false; goProfile(); }
    else goHome(false);
  } else {
    loadFolder(top.id, top.name);
  }
}

// ---------- Breadcrumb (disabled) ----------
function renderBreadcrumb() {
  breadcrumbEl.classList.add("hidden");
  breadcrumbEl.innerHTML = "";
}

// ==========================================================================
// HOME VIEW (Netflix-style rows)
// ==========================================================================

function loadHomeRows(force) {
  if (homeRowsCache && !force) {
    renderHomeFromCache();
    resumeHeroCarousel();
    return;
  }
  resetHeroState();
  loadTmdbHero();
  rowsContainerEl.innerHTML =
    '<div class="row-section"><div class="row-header"><div class="row-title">Loading...</div></div>' +
    '<div class="row-loading"><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div></div></div>';
  Android.listFiles(LOCKED_ROOT_FOLDER_ID, "onHomeRootLoaded");
}

function onHomeRootLoaded(data) {
  if (data && data.error) {
    if (data.error === "not_logged_in") { showLogin(); return; }
    rowsContainerEl.innerHTML = "";
    showStateScreen(rowsContainerEl, "\u26A0\uFE0F", "Something went wrong", escapeHtml(data.error));
    return;
  }

  var files = (data && data.files) ? data.files : [];
  var folders = [];
  var looseFiles = [];

  for (var i = 0; i < files.length; i++) {
    if (files[i].mimeType === "application/vnd.google-apps.folder") {
      folders.push(files[i]);
    } else {
      looseFiles.push(files[i]);
    }
  }

  homeRowsCache = { folders: folders, looseFiles: looseFiles, rowChildren: {} };
  renderHomeFromCache();
}

function renderHomeFromCache() {
  var folders = homeRowsCache.folders;
  var looseFiles = homeRowsCache.looseFiles;
  loadTmdbHero();     // banner: TMDB new + trending

  if (folders.length === 0 && looseFiles.length === 0) {
    rowsContainerEl.innerHTML = "";
    showStateScreen(rowsContainerEl, "\uD83D\uDCED", "Nothing found", "This Drive folder is empty.");
    return;
  }

  rowsContainerEl.innerHTML = "";
  pendingHeroChecks = folders.length + (looseFiles.length > 0 ? 1 : 0);

  folders.forEach(function (folder, idx) {
    var rowId = "row" + idx + "_" + Date.now();
    var section = buildRowSkeleton(rowId, folder.name, folder);
    rowsContainerEl.appendChild(section);

    var cachedFiles = homeRowsCache.rowChildren && homeRowsCache.rowChildren[folder.id];
    if (cachedFiles) {
      // Already fetched this session - reuse it, no fresh network call.
      renderRow(rowId, cachedFiles, folder.name);
      if (cachedFiles.length > 0) setHeroFromFiles(cachedFiles, folder.name);
      checkHeroFallback();
    } else {
      fetchRowChildren(rowId, folder);
    }
  });

  if (looseFiles.length > 0) {
    var rowId = "rowLoose_" + Date.now();
    rowsContainerEl.appendChild(buildRowSkeleton(rowId, "Files", null));
    renderRow(rowId, looseFiles);
    setHeroFromFiles(looseFiles, "Files");
    checkHeroFallback();
  }
}

function buildRowSkeleton(rowId, title, folder) {
  var section = document.createElement("div");
  section.className = "row-section";
  section.id = "section_" + rowId;

  var seeAllBtn = folder
    ? '<button class="row-seeall" data-see-all-id="' + folder.id + '" data-see-all-name="' + escapeHtml(folder.name) + '">See All</button>'
    : "";

  section.innerHTML =
    '<div class="row-header"><div class="row-title">' + escapeHtml(title) + '</div>' + seeAllBtn + '</div>' +
    '<div class="row-loading" id="loading_' + rowId + '"><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div></div>' +
    '<div class="movie-row hidden" id="row_' + rowId + '"></div>';

  if (folder) {
    var btn = section.querySelector("[data-see-all-id]");
    btn.addEventListener("click", function () {
      enterBrowseFolder(folder.id, folder.name);
    });
  }
  return section;
}

function fetchRowChildren(rowId, folder) {
  var cbName = "onRowLoaded_" + rowId;
  window[cbName] = function (data) {
    delete window[cbName];
    var files = (data && data.files) ? data.files : [];
    if (homeRowsCache && homeRowsCache.rowChildren) {
      homeRowsCache.rowChildren[folder.id] = files;
    }
    renderRow(rowId, files, folder.name);
    if (files.length > 0) setHeroFromFiles(files, folder.name);
    checkHeroFallback();
  };
  try {
    Android.listFiles(folder.id, cbName);
  } catch (e) {
    renderRow(rowId, []);
    checkHeroFallback();
  }
}

function renderRow(rowId, files) {
  var loadingEl = document.getElementById("loading_" + rowId);
  var rowEl = document.getElementById("row_" + rowId);
  if (!rowEl) return;

  if (loadingEl) loadingEl.remove();

  if (files.length === 0) {
    var section = document.getElementById("section_" + rowId);
    if (section) section.remove();
    return;
  }

  var html = "";
  files.forEach(function (f) {
    html += buildCardHtml(f);
  });
  rowEl.innerHTML = html;
  rowEl.classList.remove("hidden");

  attachCardHandlers(rowEl, false);
  lazyLoadPostersIn(rowEl);
}

// Collects EVERY folder (movie / series folders) and video file shown on Home
// into a pool. The hero then picks randomly from this pool, so folders work
// exactly like files: their name is used to fetch the backdrop.
function setHeroFromFiles(files, rowTitle) {
  for (var i = 0; i < files.length; i++) {
    var f = files[i];
    var isFolder = f.mimeType === "application/vnd.google-apps.folder";
    if (isFolder || isVideoFile(f.name)) {
      heroPool.push({ id: f.id, name: f.name, rowTitle: rowTitle, isFolder: isFolder, poster: null });
    }
  }
}

function shuffleArray(a) {
  for (var i = a.length - 1; i > 0; i--) {
    var j = Math.floor(Math.random() * (i + 1));
    var t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

// All the home rows have finished loading - shuffle the pool and start
// finding backdrops. If nothing usable is found, show "Coming Soon".
function checkHeroFallback() {
  if (onlineOn()) return;   // ON: banner TMDB se (loadTmdbHero)
  pendingHeroChecks--;
  if (pendingHeroChecks <= 0) {
    if (heroPool.length > 0) {
      heroQueue = shuffleArray(heroPool.slice());
      heroTries = 0;
      heroPending = 0;
      pumpHeroQueue();
    } else {
      setHeroComingSoon();
    }
  }
}

// Keeps up to HERO_PARALLEL backdrop requests running until we have
// HERO_MAX_CANDIDATES items with a real image (or run out of tries).
function pumpHeroQueue() {
  while (heroCandidates.length + heroPending < HERO_MAX_CANDIDATES &&
         heroPending < HERO_PARALLEL && heroQueue.length > 0 && heroTries < HERO_MAX_TRIES) {
    var item = heroQueue.shift();
    heroTries++;
    heroPending++;
    requestHeroSelection(item);
  }
  if (heroPending === 0 && heroCandidates.length === 0) setHeroComingSoon();
}

function requestHeroSelection(item) {
  var reqId = "heroSel_" + heroSession + "_" + heroTries;
  heroSelMap[reqId] = item;
  var custom = customPosterMap[posterKeyEncode(item.name)];
  if (custom) { setTimeout(function () { onHeroSelectionResolved(reqId, custom); }, 0); return; }
  try {
    Android.resolveBackdrop(item.name, reqId);
  } catch (e) {
    try { Android.resolvePoster(item.name, reqId); } catch (e2) { onHeroSelectionResolved(reqId, null); }
  }
}

var heroSelMap = {};

function onHeroSelectionResolved(reqId, dataUrl) {
  var item = heroSelMap[reqId];
  delete heroSelMap[reqId];
  var session = parseInt(reqId.split("_")[1], 10);
  if (!item || session !== heroSession) return;   // stale answer from an older Home load
  heroPending--;
  if (dataUrl && heroCandidates.length < HERO_MAX_CANDIDATES) {
    item.poster = dataUrl;
    heroCandidates.push(item);
    if (heroCandidates.length === 1) {
      startHeroCarousel();
    } else {
      renderHeroDots();
      resumeHeroCarousel();
    }
  }
  pumpHeroQueue();
}

function resetHeroState() {
  heroSession++;
  heroPool = [];
  heroQueue = [];
  heroPending = 0;
  heroTries = 0;
  heroSelMap = {};
  heroCandidates = [];
  heroCandidateIndex = 0;
  heroActiveLayer = 0;
  if (heroRotateTimer) {
    clearInterval(heroRotateTimer);
    heroRotateTimer = null;
  }
  [heroBg0El, heroBg1El].forEach(function (el) {
    if (el) { el.classList.remove("active"); el.style.backgroundImage = ""; }
  });
  if (heroDotsEl) heroDotsEl.innerHTML = "";
  if (heroTitleEl) heroTitleEl.textContent = "";
}

function startHeroCarousel() {
  if (heroRotateTimer) { clearInterval(heroRotateTimer); heroRotateTimer = null; }
  renderHeroDots();
  showHeroCandidate(0);
  if (heroCandidates.length > 1) {
    heroRotateTimer = setInterval(function () {
      var nextIdx = (heroCandidateIndex + 1) % heroCandidates.length;
      showHeroCandidate(nextIdx);
    }, HERO_ROTATE_MS);
  }
}

// Battery-saver: stop the auto-rotate interval whenever the hero banner
// isn't actually visible (user left Home tab, or app went to background).
// Position (heroCandidateIndex) is kept, so resuming just continues from
// where it left off instead of restarting the whole cycle.
function pauseHeroCarousel() {
  if (heroRotateTimer) {
    clearInterval(heroRotateTimer);
    heroRotateTimer = null;
  }
}

function resumeHeroCarousel() {
  if (!heroRotateTimer && heroCandidates.length > 1 && viewMode === "home" && !document.hidden) {
    heroRotateTimer = setInterval(function () {
      var nextIdx = (heroCandidateIndex + 1) % heroCandidates.length;
      showHeroCandidate(nextIdx);
    }, HERO_ROTATE_MS);
  }
}

function renderHeroDots() {
  if (!heroDotsEl) return;
  if (heroCandidates.length <= 1) { heroDotsEl.innerHTML = ""; return; }
  var html = "";
  for (var i = 0; i < heroCandidates.length; i++) {
    html += '<div class="dot' + (i === heroCandidateIndex ? " active" : "") + '"></div>';
  }
  heroDotsEl.innerHTML = html;
}

// "Attack.on.Titan.2015.1080p.BluRay.mkv" -> "Attack on Titan"
function heroDisplayName(name) {
  var t = (name || "").replace(/\.(mkv|mp4|avi|mov)$/i, "");
  t = t.replace(/[._]+/g, " ");
  var cut = t.search(/[\s(\[-]+((19|20)\d{2}|\d{3,4}p|4k|uhd|bluray|brrip|web-?dl|webrip|hdrip|hdtv|x26[45]|hevc|s\d{1,2}(e\d{1,2})?|season\s?\d+)\b/i);
  if (cut > 0) t = t.slice(0, cut);
  return t.replace(/\s+/g, " ").trim() || (name || "");
}

function setHeroTitle(text) {
  if (!heroTitleEl) return;
  if (heroTitleEl.textContent === text) return;
  heroTitleEl.classList.add("swap");
  setTimeout(function () {
    heroTitleEl.textContent = text;
    heroTitleEl.classList.remove("swap");
  }, 220);
}

function showHeroCandidate(idx) {
  var c = heroCandidates[idx];
  if (!c) return;
  heroCandidateIndex = idx;

  heroTagEl.textContent = c.type ? c.rowTitle : "TRENDING IN " + c.rowTitle.toUpperCase();
  setHeroTitle(c.type ? c.name : heroDisplayName(c.name));
  heroPlayBtn.onclick = function () {
    if (c.type) playTmdbItem(c.id, c.type, c.name);
    else if (c.isFolder) openFolderSmart(c.id, c.name);
    else playVideo(c.id, c.name, null);
  };

  if (c.poster) {
    applyHeroBackground(c.poster);
  } else {
    requestHeroPoster(c.name, idx);
  }

  if (heroDotsEl) {
    var dots = heroDotsEl.querySelectorAll(".dot");
    dots.forEach(function (d, i) { d.classList.toggle("active", i === idx); });
  }
}

function applyHeroBackground(url) {
  var showEl = heroActiveLayer === 0 ? heroBg1El : heroBg0El;
  var hideEl = heroActiveLayer === 0 ? heroBg0El : heroBg1El;
  if (!showEl || !hideEl) return;
  showEl.style.backgroundImage = url ? "url('" + url + "')" : "";
  showEl.classList.add("active");
  hideEl.classList.remove("active");
  heroActiveLayer = heroActiveLayer === 0 ? 1 : 0;
}

function setHeroComingSoon() {
  heroTagEl.textContent = "COMING SOON";
  setHeroTitle("");
  applyHeroBackground(null);
  heroPlayBtn.onclick = function () { showToast("Coming soon!"); };
}

function requestHeroPoster(fileName, idx) {
  var customUrl = customPosterMap[posterKeyEncode(fileName)];
  if (customUrl) {
    heroCandidates[idx].poster = customUrl;
    if (idx === heroCandidateIndex) applyHeroBackground(customUrl);
    return;
  }
  try {
    Android.resolveBackdrop(fileName, "heroReq_" + idx);
  } catch (e) {
    // Older APK build without resolveBackdrop - fall back to the poster
    try { Android.resolvePoster(fileName, "heroReq_" + idx); } catch (e2) { /* ignore */ }
  }
}

// ==========================================================================
// BROWSE VIEW (old grid drilldown - after entering a folder)
// ==========================================================================

function enterBrowseFolder(id, name, prefetched) {
  if (guardLock(id)) return;
  viewMode = "browse";
  appRoot.classList.add("browse-mode", "drive-browse");
  folderStack.push({ id: id, name: name });
  profileViewEl.classList.add("hidden");
  requestViewEl.classList.add("hidden");
  settingsViewEl.classList.add("hidden");
  homeViewEl.classList.add("hidden");
  contentEl.classList.remove("hidden");
  loadFolder(id, name, prefetched);
}

function loadFolder(folderId, folderName, prefetched) {
  currentFolderId = folderId;
  renderBreadcrumb();
  if (prefetched) { onFilesLoaded(prefetched); return; }
  showLoadingState(contentEl);
  Android.listFiles(folderId, "onFilesLoaded");
}

function onFilesLoaded(data) {
  renderGrid(data, contentEl, false);
}

// ---------- Search ----------
function openSearch() {
  searchOverlay.classList.add("active");
  if (!searchInput.value) { renderSearchHome(); loadTrending(); }
  setTimeout(function () { searchInput.focus(); }, 150);
}

function closeSearch() {
  lastSearchKey = "";
  searchRequestSeq++;
  searchOverlay.classList.remove("active");
  searchInput.value = "";
  btnClearSearch.style.display = "none";
  searchResultLabel.classList.add("hidden");
  searchBody.innerHTML = "";
  searchBody.appendChild(searchIdleState);
}

function clearSearch() {
  lastSearchKey = "";
  searchRequestSeq++;
  searchInput.value = "";
  btnClearSearch.style.display = "none";
  searchResultLabel.classList.add("hidden");
  searchBody.innerHTML = "";
  searchBody.appendChild(searchIdleState);
  renderSearchHome();
  searchInput.focus();
}

var searchRequestSeq = 0;

searchInput.addEventListener("input", function () {
  var keyword = searchInput.value.trim();
  btnClearSearch.style.display = keyword.length ? "flex" : "none";
  clearTimeout(searchTimer);

  if (keyword.length === 0) {
    searchResultLabel.classList.add("hidden");
    searchBody.innerHTML = "";
    searchBody.appendChild(searchIdleState);
    renderSearchHome();
    return;
  }

  if (keyword.toLowerCase() === "#debug") {   // type #debug in search to see what the index holds
    searchResultLabel.classList.add("hidden");
    searchBody.innerHTML = '<pre style="white-space:pre-wrap;padding:16px;color:#ccc;font-size:13px;">'
      + escapeHtml(Android.searchDebug()) + '</pre>';
    lastSearchKey = "";
    return;
  }

  // 1) INSTANT: folders straight from the in-memory index, on every keystroke.
  //    Also trigger TMDB search right away so user never sees an empty/stuck screen.
  var mySeq = ++searchRequestSeq;
  var localFiles = [];
  try {
    var local = JSON.parse(Android.searchLocal(keyword));
    localFiles = (local && local.files) ? local.files : [];
    if (localFiles.length > 0) {
      showSearchResults(local, keyword);
    } else if (local && local.ready) {
      searchBody.innerHTML = "";
      searchResultLabel.classList.add("hidden");
      lastSearchKey = "";
    }
    if (local && !local.ready && lastSearchKey === "") {
      showStateScreen(searchBody, "\u23F3", "Search ready ho raha hai", "Folder list load ho rahi hai, bas thodi der...");
    }
  } catch (e) { }
  if (keyword.length >= 2) {
    searchBody.innerHTML = "";
    searchResultLabel.classList.remove("hidden");
    searchResultLabel.textContent = 'Results for "' + keyword + '"';
    if (localFiles.length > 0) {
      renderGrid({ files: localFiles }, searchBody, true);
    }
    searchTmdbFallback(keyword, localFiles);
  }

  // 2) A moment later (only when typing pauses): folders + files from Drive,
  //    swapped in silently if anything changed.
  searchTimer = setTimeout(function () {
    var cbName = "onSearchResults_" + mySeq;
    window[cbName] = function (data) {
      delete window[cbName];
      if (mySeq !== searchRequestSeq) return;
      showSearchResults(data, searchInput.value.trim());
    };
    Android.searchFiles(keyword, cbName);
  }, 250);
});

// ---------- Analytics + admin remote control ----------
function logEv(type, detail) {
  try { Android.logEvent(type, String(detail || "")); } catch (e) { }
}

var userMaxQuality = 0;   // set by the admin (0 = no limit)
function applyControl(c) {
  c = c || {};
  userMaxQuality = parseInt(c.maxQuality, 10) || 0;
  if (c.msg && c.msg.id && c.msg.text) {
    var seen = "";
    try { seen = localStorage.getItem("dflix_last_admin_msg") || ""; } catch (e) { }
    if (String(c.msg.id) !== seen) {
      try { localStorage.setItem("dflix_last_admin_msg", String(c.msg.id)); } catch (e) { }
      showResumePopup({
        badge: "MESSAGE", title: "D-FLIX", sub: String(c.msg.text), pct: null,
        options: [{ primary: true, icon: "play", label: "OK", sub: "", onClick: function () { } }]
      });
    }
  }
}
function onControl(c) { applyControl(c); }
setTimeout(function () {
  try { applyControl(JSON.parse(Android.getControl() || "{}")); } catch (e) { }
}, 1500);

var searchLogTimer = null;
var lastSearchKey = "";
function showSearchResults(data, keyword) {
  var ids = (data && data.files) ? data.files.map(function (f) { return f.id; }).join(",") : "ERR";
  if (data && data.error) ids = "ERR:" + data.error;
  var key = keyword + "|" + ids;
  if (key === lastSearchKey) return;           // same results - don't re-render (no flicker)
  lastSearchKey = key;
  searchResultLabel.classList.remove("hidden");
  searchResultLabel.textContent = 'Results for "' + keyword + '"';
  renderGrid(data, searchBody, true);
  // Always show TMDB Online Embed results alongside Drive, excluding titles already on Drive
  if (data && !data.error) {
    searchTmdbFallback(keyword, data.files || []);
  }

  // log the keyword once the user stays on it for 2 seconds (not every typed letter)
  clearTimeout(searchLogTimer);
  if (data && !data.error && data.files) {
    var cnt = data.files.length;
    searchLogTimer = setTimeout(function () {
      if (!searchOverlay.classList.contains("active")) return;
      if (String(searchInput.value || "").trim().toLowerCase() !== String(keyword).trim().toLowerCase()) return;
      logEv(cnt === 0 ? "search_miss" : "search", keyword);
      if (cnt > 0) saveRecent(keyword);
    }, 2000);
  }
}

// ==========================================================================
// SHARED CARD RENDERING (used by both the grid and the row)
// ==========================================================================

var posterUidSeq = 0;
var browseReturnToProfile = false;
var actionSheetParentHint = null;

function buildCardHtml(f) {
  var isFolder = f.mimeType === "application/vnd.google-apps.folder";
  var isVideo = !isFolder && isVideoFile(f.name);
  var isHtml = !isFolder && !isVideo && isHtmlFile(f.name);
  posterUidSeq++;
  var uid = "poster_u" + posterUidSeq;

  var lockedItem = !!f.locked || isLk(f.id);
  var html = '<div class="grid-card' + (isFolder ? " folder-card" : "") + (lockedItem ? " locked" : "") + '" '
    + 'data-id="' + f.id + '" data-name="' + escapeHtml(f.name) + '" data-folder="' + isFolder + '" '
    + 'tabindex="0">';

  if (isVideo) {
    // video FILES don't load a poster any more - only folders do (saves data + keeps TV fast)
    html += '<div class="no-poster"><div class="gi">\uD83C\uDFAC</div></div>';
    html += '<span class="badge">HD</span>';
  } else if (isFolder) {
    html += '<div class="no-poster" id="' + uid + '" data-poster-query="' + escapeHtml(f.name) + '"><div class="gi">\uD83D\uDCC1</div></div>';
  } else if (isHtml) {
    html += '<div class="no-poster" id="' + uid + '" data-poster-query="' + escapeHtml(f.name) + '" data-poster-mode="custom-only" data-fallback-icon="\uD83C\uDF10"><div class="gi">\uD83C\uDF10</div></div>';
    html += '<span class="badge">WEB</span>';
  } else {
    html += '<div class="no-poster"><div class="gi">' + getFileIcon(f.name) + '</div></div>';
  }

  if (lockedItem) html += '<div class="lock-badge">\uD83D\uDD12</div>';
  html += '<div class="grid-name">' + escapeHtml(f.name) + '</div>';
  html += '</div>';
  return html;
}

function attachCardHandlers(container, isSearchContext) {
  var items = container.querySelectorAll(".grid-card");
  items.forEach(function (item) {
    item.addEventListener("click", function () {
      var id = item.getAttribute("data-id");
      var name = item.getAttribute("data-name");
      var isFolder = item.getAttribute("data-folder") === "true";

      if (guardLock(id)) return;
      if (isSearchContext) closeSearch();
      if (isFolder) {
        // Folder: no popup - open it directly (movie / episode folders with 1080p/720p/480p show a quality picker)
        openFolderSmart(id, name, isSearchContext);
      } else {
        // Movie / file: centered Play + Download popup
        // (when browsing a folder, that folder is this file's parent - saves a Drive lookup)
        actionSheetParentHint = (!isSearchContext && container === contentEl && viewMode === "browse") ? currentFolderId : null;
        openActionSheet(id, name, isFolder);
      }
    });
  });
}

// ---------- Render (classic 3-column grid - used by both browse-mode and search) ----------
function renderGrid(data, container, isSearch) {
  if (data && data.error) {
    if (data.error === "not_logged_in") {
      showLogin();
      return;
    }
    if (data.error === "locked") {
      showStateScreen(container, "\uD83D\uDD12", "Locked", "This folder is locked by the admin.");
      return;
    }
    showStateScreen(container, "\u26A0\uFE0F", "Something went wrong", escapeHtml(data.error));
    showToast("Error: " + data.error);
    return;
  }

  var files = (data && data.files) ? data.files : [];

  if (files.length === 0 && isSearch) {
    container.innerHTML = "";   // Drive me nahi mila: sirf TMDB wala section dikhega
    return;
  }

  if (files.length === 0) {
    showStateScreen(container, "\uD83D\uDCED", "Nothing found",
      isSearch ? "No folder or file found with this name." : "This folder is empty.");
    return;
  }

  var html = '<div class="movie-grid">';
  for (var i = 0; i < files.length; i++) {
    html += buildCardHtml(files[i]);
  }
  html += '</div>';
  container.innerHTML = html;

  attachCardHandlers(container, isSearch);
  lazyLoadPostersIn(container);
}

// ---------- State screens ----------
function showLoadingState(container) {
  container.innerHTML = '<div class="state-screen"><div class="spinner"></div><div class="msg">Loading...</div></div>';
}

function showStateScreen(container, emoji, title, msg) {
  container.innerHTML = '<div class="state-screen">'
    + '<div class="emoji">' + emoji + '</div>'
    + '<div class="title">' + title + '</div>'
    + '<div class="msg">' + msg + '</div>'
    + '</div>';
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  setTimeout(function () { toastEl.classList.remove("show"); }, 2500);
}

// ==========================================================================
// ADMIN LOCKS (see LockManager.java) - the app decides with Android.isLockedId(id);
// the real enforcement is in Java (listing, search, /stream/, downloads), this is the UI part.
// ==========================================================================
function isLk(id) { try { return !!Android.isLockedId(id); } catch (e) { return false; } }
function lockedToast() { showToast("\uD83D\uDD12 Locked by admin - ask the admin for access"); }
function guardLock(id) { if (id && isLk(id)) { lockedToast(); return true; } return false; }

// Admin changed the locks -> refresh whatever the user is looking at
function onLocksChanged() {
  try {
    if (viewMode === "browse" && currentFolderId) { loadFolder(currentFolderId, ""); }
    else if (viewMode === "home") { goHome(true); }
    else if (viewMode === "movies") { goMovies(); }
    else if (viewMode === "webseries") { goWebSeries(); }
  } catch (e) { }
}

// ==========================================================================
// TMDB POSTERS (lazy load) - now used for both folder-cards and video-cards
// ==========================================================================

function isVideoFile(name) {
  var lower = name.toLowerCase();
  return lower.endsWith(".mkv") || lower.endsWith(".mp4") || lower.endsWith(".avi") || lower.endsWith(".mov");
}

// .html/.htm files get opened in the app's own in-app WebView
// (HtmlViewerActivity) with full JS + CSS support, instead of being
// played in the built-in player like video files are.
function isHtmlFile(name) {
  var lower = name.toLowerCase();
  return lower.endsWith(".html") || lower.endsWith(".htm");
}

function lazyLoadPostersIn(container) {
  var targets = container.querySelectorAll("[data-poster-query]");
  function resolveEl(el) {
    if (el.getAttribute("data-poster-mode") === "custom-only") {
      requestCustomPosterOnly(el.getAttribute("data-poster-query"), el);
      return;
    }
    var persist = null;
    var pType = el.getAttribute("data-persist-type");
    if (pType === "file") persist = { type: "file", id: el.getAttribute("data-persist-id") };
    else if (pType === "folder") persist = { type: "folder", name: el.getAttribute("data-persist-name") };
    requestPoster(el.getAttribute("data-poster-query"), el, persist);
  }
  if (!("IntersectionObserver" in window)) {
    targets.forEach(resolveEl);
    return;
  }
  var observer = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (entry.isIntersecting) {
        observer.unobserve(entry.target);
        resolveEl(entry.target);
      }
    });
  }, { rootMargin: "200px" });
  targets.forEach(function (el) { observer.observe(el); });
}

var LOCAL_SERVER_BASE = "http://127.0.0.1:8765";

// Turns a Drive fileId or folder name into a filesystem/URL-safe key for
// the poster saved on disk. A short numeric hash suffix is added so two
// names that only differ by punctuation (which both sanitize to the same
// string) don't collide and overwrite each other's poster.
function posterFileKey(prefix, raw) {
  raw = raw || "";
  var safe = raw.replace(/[^A-Za-z0-9_\-]/g, "_").slice(0, 80);
  var hash = 0;
  for (var i = 0; i < raw.length; i++) {
    hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0;
  }
  return prefix + safe + "_" + Math.abs(hash);
}

function downloadPosterUrl(key) {
  if (shareRemote) return "http://" + shareRemote.ip + ":8766/dflix/poster/" + key + ".jpg?c=" + shareRemote.code;
  return LOCAL_SERVER_BASE + "/poster/" + key + ".jpg";
}

var posterRequestSeq = 0;
var pendingPosterRequests = {};
var pendingPosterPersist = {};

// Same idea as requestPoster(), but ONLY ever checks the admin's Firebase
// custom-poster map - never falls back to a TMDB lookup, since an .html
// file isn't a movie/show and has no TMDB entry to match against. If no
// custom poster was set for it, the globe icon placeholder just stays as-is.
function requestCustomPosterOnly(query, iconEl) {
  if (!query || !iconEl) return;
  var customUrl = customPosterMap[posterKeyEncode(query)];
  if (!customUrl) return;

  var fallbackIcon = iconEl.getAttribute("data-fallback-icon") || "\uD83C\uDF10";
  var img = document.createElement("img");
  img.className = "thumb";
  img.src = customUrl;
  // If the Firebase poster URL 404s or fails to load, quietly fall back
  // to the globe icon instead of showing a broken-image icon forever.
  img.addEventListener("error", function () {
    var div = document.createElement("div");
    div.className = "no-poster";
    div.innerHTML = '<div class="gi">' + fallbackIcon + '</div>';
    img.replaceWith(div);
  }, { once: true });
  iconEl.replaceWith(img);
}

function requestPoster(query, iconEl, persist) {
  if (!query) return;
  var customUrl = customPosterMap[posterKeyEncode(query)];
  if (customUrl) {
    if (iconEl) applyPosterImage(iconEl, customUrl);
    if (persist) persistDownloadPoster(persist, customUrl);
    return;
  }
  try {
    posterRequestSeq++;
    var reqId = "p" + posterRequestSeq;
    if (iconEl) pendingPosterRequests[reqId] = iconEl;
    if (persist) pendingPosterPersist[reqId] = persist;
    Android.resolvePoster(query, reqId);
  } catch (e) {
    // Android.resolvePoster is not available (older build) - just leave the icon as is
  }
}

// Kicks off a poster fetch purely to save it for offline use later (no
// on-screen icon to fill in yet) - used the moment a download starts, so
// by the time it finishes the poster is already saved alongside it.
function prefetchDownloadPoster(query, persist) {
  requestPoster(query, null, persist);
}

// Downloaded items are meant to work fully offline, so once a poster is
// resolved for something the user downloaded, its JPEG bytes are saved
// as a small file on disk (via the native bridge) instead of as base64
// text inside WebView localStorage - localStorage has only a ~5-10MB
// total cap, which base64 posters for 100+ downloads would burn through
// fast. Only a short "posterKey" reference is kept in localStorage;
// the actual image is fetched back from the local server when needed.
//
// dataUrl here is USUALLY already a "data:image/jpeg;base64,..." string
// (that's what TMDB posters resolve to). But it can also be a plain
// "https://..." URL when an admin has set a CUSTOM poster (see
// customPosterMap above) - Android.savePosterFile() can only write real
// image bytes, not a remote URL. A plain URL is downloaded on the NATIVE
// side instead of via a JS fetch() (see saveCustomPosterFile / onCustomPosterSaved
// below) - a WebView fetch() would often get silently blocked by CORS for
// external image hosts, which used to leave a "posterKey" recorded as if
// saving had worked, so the poster would later show as a broken image
// (especially offline). Downloading it natively avoids the CORS problem
// entirely and only records the posterKey once the bytes are confirmed
// saved to disk.
var customPosterSaveSeq = 0;
var pendingCustomPosterSaves = {};

function persistDownloadPoster(persist, dataUrl) {
  if (!persist || !dataUrl) return;

  if (dataUrl.indexOf("data:") !== 0) {
    var key = persist.type === "file"
      ? posterFileKey("f_", persist.id)
      : posterFileKey("d_", persist.name);
    customPosterSaveSeq++;
    var reqId = "cp" + customPosterSaveSeq;
    pendingCustomPosterSaves[reqId] = { persist: persist, key: key };
    try {
      Android.saveCustomPosterFile(key, dataUrl, reqId);
    } catch (e) {
      // Older APK build without this bridge method yet - nothing more we
      // can safely do for a remote URL without risking a broken poster,
      // so just leave the placeholder icon in place.
      delete pendingCustomPosterSaves[reqId];
    }
    return;
  }

  savePosterBytesToDisk(persist, dataUrl);
}

// Called from Java once saveCustomPosterFile() finishes downloading (or
// fails to download) a custom poster URL.
function onCustomPosterSaved(requestId, ok) {
  var entry = pendingCustomPosterSaves[requestId];
  delete pendingCustomPosterSaves[requestId];
  if (!entry || !ok) return; // download failed - leave placeholder icon, try again next time
  var persist = entry.persist;
  if (persist.type === "file") {
    upsertDownloadEntry({ id: persist.id, posterKey: entry.key });
  } else if (persist.type === "folder") {
    saveDownloadFolderPoster(persist.name, entry.key);
  }
  if (viewMode === "downloads") renderDownloadsList();
}

function savePosterBytesToDisk(persist, dataUrl) {
  var key = persist.type === "file"
    ? posterFileKey("f_", persist.id)
    : posterFileKey("d_", persist.name);

  var savedToDisk = false;
  try {
    Android.savePosterFile(key, dataUrl);
    savedToDisk = true;
  } catch (e) {
    // Older APK build without this bridge method yet - fall back to
    // storing the base64 image directly, same as before.
  }

  if (persist.type === "file") {
    if (savedToDisk) upsertDownloadEntry({ id: persist.id, posterKey: key });
    else upsertDownloadEntry({ id: persist.id, poster: dataUrl });
  } else if (persist.type === "folder") {
    saveDownloadFolderPoster(persist.name, savedToDisk ? key : dataUrl);
  }
  if (viewMode === "downloads") renderDownloadsList();
}

var DOWNLOAD_FOLDER_POSTERS_KEY = "dflix_download_folder_posters";

function loadDownloadFolderPosters() {
  if (shareRemote) return shareRemote.folderPosters || {};
  try {
    var raw = localStorage.getItem(DOWNLOAD_FOLDER_POSTERS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (e) { return {}; }
}

// Stored value is either a small posterKey (new, disk-based) or - for
// entries saved by an older build - a full "data:image/..." base64
// string. Both are valid straight in an <img src>, so callers don't need
// to care which one it is; this just resolves it to a usable src.
function resolveStoredPosterSrc(value) {
  if (!value) return null;
  if (value.indexOf("data:") === 0) return value;
  return downloadPosterUrl(value);
}

function saveDownloadFolderPoster(folderName, keyOrDataUrl) {
  schedulePushShareData();
  try {
    var map = loadDownloadFolderPostersLocal();
    map[folderName] = keyOrDataUrl;
    localStorage.setItem(DOWNLOAD_FOLDER_POSTERS_KEY, JSON.stringify(map));
  } catch (e) { /* storage full/unavailable - ignore */ }
}

function removeDownloadFolderPoster(folderName) {
  try {
    var map = loadDownloadFolderPosters();
    var stored = map[folderName];
    if (stored) {
      delete map[folderName];
      localStorage.setItem(DOWNLOAD_FOLDER_POSTERS_KEY, JSON.stringify(map));
      if (stored.indexOf("data:") !== 0) {
        try { Android.deletePosterFile(stored); } catch (e) { /* older APK - ignore */ }
      }
    }
  } catch (e) { /* ignore */ }
}

function applyPosterImage(iconEl, url) {
  var img = document.createElement("img");
  img.className = "thumb";
  img.src = url;
  iconEl.replaceWith(img);
}

// Saved poster files are served from disk via the local server
// (http://127.0.0.1:8765/poster/{key}.jpg). If that file is ever missing
// (app data was cleared, the .jpg somehow never got written, etc.) the
// <img> would otherwise just show a broken-image icon forever. This swaps
// it back to the normal placeholder icon instead, so the UI never shows
// an error - it just falls back to looking like an unresolved poster.
function attachPosterErrorFallback(container) {
  container.querySelectorAll("img.thumb[data-fallback-icon]").forEach(function (img) {
    img.addEventListener("error", function () {
      var icon = img.getAttribute("data-fallback-icon");
      var div = document.createElement("div");
      div.className = "no-poster";
      div.innerHTML = '<div class="gi">' + icon + '</div>';
      img.replaceWith(div);
    }, { once: true });
  });
}

function onPosterResolved(requestId, dataUrl) {
  if (requestId.indexOf("heroSel_") === 0) {
    onHeroSelectionResolved(requestId, dataUrl);
    return;
  }
  if (requestId.indexOf("heroReq_") === 0) {
    var idx = parseInt(requestId.slice(8), 10);
    if (dataUrl && heroCandidates[idx]) {
      heroCandidates[idx].poster = dataUrl;
      if (idx === heroCandidateIndex) applyHeroBackground(dataUrl);
    }
    return;
  }
  var iconEl = pendingPosterRequests[requestId];
  delete pendingPosterRequests[requestId];
  var persist = pendingPosterPersist[requestId];
  delete pendingPosterPersist[requestId];
  if (dataUrl && persist) persistDownloadPoster(persist, dataUrl);
  if (!iconEl || !dataUrl) return;
  applyPosterImage(iconEl, dataUrl);
}

// ==========================================================================
// ACTION SHEET (on every card tap: Play/View + Download)
// ==========================================================================

function formatBytes(bytes) {
  var n = parseInt(bytes, 10);
  if (!n || n <= 0) return "";
  var units = ["B", "KB", "MB", "GB", "TB"];
  var i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return n.toFixed(n >= 10 || i === 0 ? 0 : 1) + " " + units[i];
}

function openActionSheet(id, name, isFolder) {
  if (guardLock(id)) return;
  actionSheetTitle.textContent = name;

  var playIcon = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
  var folderIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg>';
  var downloadIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>';

  var isHtml = !isFolder && isHtmlFile(name);

  var html = "";
  if (isFolder) {
    html += '<div class="action-option" id="actionPrimary">'
      + '<div class="a-icon">' + folderIcon + '</div>'
      + '<div><div class="a-label">View Folder</div><div class="a-sub">View files inside</div></div>'
      + '</div>';
    html += '<div class="action-option" id="actionDownload">'
      + '<div class="a-icon">' + downloadIcon + '</div>'
      + '<div><div class="a-label">Download Folder</div><div class="a-sub">Saved inside the app (offline)</div></div>'
      + '</div>';
  } else if (isHtml) {
    html += '<div class="action-option" id="actionPrimary">'
      + '<div class="a-icon">' + playIcon + '</div>'
      + '<div><div class="a-label">Open</div><div class="a-sub">View this page in-app (JS &amp; CSS supported)</div></div>'
      + '</div>';
    html += '<div class="action-option" id="actionDownload">'
      + '<div class="a-icon">' + downloadIcon + '</div>'
      + '<div><div class="a-label">Download</div><div class="a-sub">Saved inside the app (offline)</div></div>'
      + '</div>';
  } else {
    html += '<div class="action-option" id="actionPrimary">'
      + '<div class="a-icon">' + playIcon + '</div>'
      + '<div><div class="a-label">Play</div><div class="a-sub">Stream and watch instantly</div></div>'
      + '</div>';
    html += '<div class="action-option" id="actionDownload">'
      + '<div class="a-icon">' + downloadIcon + '</div>'
      + '<div><div class="a-label">Download</div><div class="a-sub">Saved inside the app (offline)</div></div>'
      + '</div>';
  }
  actionSheetBody.innerHTML = html;

  document.getElementById("actionPrimary").addEventListener("click", function () {
    closeActionSheet();
    if (isFolder) {
      openFolderSmart(id, name);
    } else if (isHtml) {
      // Opened from the SAME folder that's currently being browsed, so
      // any sibling .css/.js the page references resolves correctly too.
      Android.openHtmlFile(id, name, actionSheetParentHint || "", id);
    } else {
      playVideo(id, name, actionSheetParentHint);
    }
  });

  document.getElementById("actionDownload").addEventListener("click", function () {
    closeActionSheet();
    if (isFolder) {
      startFolderDownload(id, name);
    } else {
      askDlLocation(function () { startFileDownload(id, name); });
    }
  });

  clearTimeout(actionSheetCloseTimer);
  actionSheetOverlay.classList.remove("closing");
  actionSheetOverlay.classList.add("active");
}

var actionSheetCloseTimer = null;
function closeActionSheet() {
  if (!actionSheetOverlay.classList.contains("active")) return;
  actionSheetOverlay.classList.add("closing");
  clearTimeout(actionSheetCloseTimer);
  actionSheetCloseTimer = setTimeout(function () {
    actionSheetOverlay.classList.remove("active", "closing");
  }, 180);
}

// ==========================================================================
// DOWNLOADS
// Files are saved only in the app's own private storage (they don't show
// up in the public "Downloads" folder or in any file manager) - so no
// storage permission needs to be requested either. Progress (how much has
// downloaded, at what speed) is updated here through a live callback from Java:
//   onDownloadProgress(fileId, receivedBytes, totalBytes, speedBytesPerSec)
//   onDownloadComplete(fileId)
//   onDownloadError(fileId, message)
//   onDownloadCancelled(fileId)
//   onDownloadPaused(fileId)
//   onFolderDownloadQueued(filesJsonArrayString)  (folder scan ke baad)
// ==========================================================================

var DOWNLOADS_STORAGE_KEY = "dflix_downloads_v2";

// When connected to another device (Share over Wi-Fi/hotspot) shareRemote = {ip, code, name, items, folderPosters}
// and the Downloads tab shows THAT device's downloads (read-only). Otherwise it is this device's own list.
var shareRemote = null;

function loadDownloadsLocal() {
  try {
    var raw = localStorage.getItem(DOWNLOADS_STORAGE_KEY);
    var list = raw ? JSON.parse(raw) : [];
    // an entry without a name used to crash the whole list (blank screen): repair it
    list.forEach(function (item) {
      if (item.name) return;
      var real = "";
      try { real = Android.getDownloadName(item.id); } catch (e) { }
      item.name = real || "D-FLIX Video.mp4";
    });
    return list;
  } catch (e) {
    return [];
  }
}

function loadDownloads() {
  return shareRemote ? shareRemote.items : loadDownloadsLocal();
}

function saveDownloads(list) {
  try {
    localStorage.setItem(DOWNLOADS_STORAGE_KEY, JSON.stringify(list));
  } catch (e) { /* storage full/unavailable - ignore */ }
  schedulePushShareData();
}

// When the app reopens, the real native task for items that had a
// "downloading" status doesn't survive (the process itself has
// restarted), so they're immediately marked as "error" (retry-able).
(function sanitizeStaleDownloadsOnLoad() {
  var list = loadDownloadsLocal();
  var changed = false;
  list.forEach(function (item) {
    if (item.status === "downloading") {
      item.status = "error";
      item.errorMsg = "Download stopped because the app was closed";
      changed = true;
    }
  });
  if (changed) saveDownloads(list);
})();

function upsertDownloadEntry(patch) {
  var list = loadDownloadsLocal();
  var idx = -1;
  for (var i = 0; i < list.length; i++) {
    if (list[i].id === patch.id) { idx = i; break; }
  }
  if (idx === -1) {
    list.unshift(patch);
  } else {
    // Only update the fields, don't touch the position - otherwise on
    // every onDownloadProgress tick (which comes roughly every ~500ms)
    // this item would jump to the top of the list, and the whole
    // sequence (like Episode 1, Episode 2, Episode 3...) would keep
    // getting shuffled around.
    var merged = list[idx];
    for (var key in patch) {
      if (patch.hasOwnProperty(key)) merged[key] = patch[key];
    }
    list[idx] = merged;
  }
  if (list.length > 2000) list = list.slice(0, 2000);
  saveDownloads(list);
  return list;
}

// When a folder download starts, all its files are added to the list
// together, in their original (natural) order. Calling upsertDownloadEntry
// one at a time would reverse the order (the last file would end up on
// top) - so here the whole batch is prepended at once, in the correct order.
function upsertDownloadEntriesBatch(patches) {
  if (!patches || patches.length === 0) return;
  var list = loadDownloadsLocal();
  var newIds = {};
  patches.forEach(function (p) { newIds[p.id] = true; });
  list = list.filter(function (item) { return !newIds[item.id]; });
  list = patches.concat(list);
  if (list.length > 2000) list = list.slice(0, 2000);
  saveDownloads(list);
}

function findDownloadEntry(id) {
  var list = loadDownloads();
  for (var i = 0; i < list.length; i++) {
    if (list[i].id === id) return list[i];
  }
  return null;
}

// For automatic situations like cancel/error, remove from the list without
// a confirmation - the file has already been deleted natively (LocalDownloadManager).
function removeDownloadEntryQuiet(id) {
  var list = loadDownloadsLocal().filter(function (i) { return i.id !== id; });
  saveDownloads(list);
  renderDownloadsList();
  refreshDownloadFolderViewIfOpen();
}

// If the user presses the "Delete/Cancel" button, show a confirmation popup first.
function openConfirmDelete(id, name) {
  if (shareRemote) return;   // other device's downloads are read-only
  var item = findDownloadEntry(id);
  var isDownloading = item && item.status === "downloading";
  confirmTitle.textContent = isDownloading ? "Cancel download?" : "Delete?";
  confirmMsg.textContent = isDownloading
    ? 'Stopping the download of "' + name + '" will delete the incomplete file.'
    : '"' + name + '" will be permanently deleted. This cannot be undone.';
  confirmDeleteBtn.onclick = function () {
    closeConfirm();
    performDelete(id, name);
  };
  confirmOverlay.classList.add("active");
}

function closeConfirm() {
  confirmOverlay.classList.remove("active");
  confirmDeleteBtn.textContent = "Delete";
}

// For deleting an entire folder (all files inside it, whether already
// downloaded or still in progress) with a single confirmation.
function openConfirmDeleteFolder(folderName) {
  if (shareRemote) return;
  var items = loadDownloads().filter(function (i) { return i.folderName === folderName; });
  confirmTitle.textContent = "Delete All";
  confirmMsg.textContent = 'All (' + items.length + ') files in "' + folderName + '" will be permanently deleted.';
  confirmDeleteBtn.onclick = function () {
    closeConfirm();
    performDeleteFolder(folderName);
  };
  confirmOverlay.classList.add("active");
}

function performDeleteFolder(folderName) {
  if (shareRemote) return;
  var items = loadDownloads().filter(function (i) { return i.folderName === folderName; });
  items.forEach(function (item) {
    try { Android.deleteDownloadedFile(item.id, item.name); } catch (e) { /* even on an older APK, still remove it from the list */ }
  });
  var list = loadDownloads().filter(function (i) { return i.folderName !== folderName; });
  saveDownloads(list);
  removeDownloadFolderPoster(folderName);
  if (viewMode === "downloadFolder" && currentDownloadFolderName === folderName) {
    goDownloads();
  } else {
    renderDownloadsList();
  }
  showToast('"' + folderName + '" was deleted');
}

// The actual delete after confirmation: the native side also removes the file from disk.
function performDelete(id, name) {
  if (shareRemote) return;
  try {
    Android.deleteDownloadedFile(id, name);
  } catch (e) { /* even on an older APK, still remove it from the list */ }
  var item = findDownloadEntry(id);
  if (item && item.posterKey) {
    try { Android.deletePosterFile(item.posterKey); } catch (e) { /* older APK - ignore */ }
  }
  var list = loadDownloads().filter(function (i) { return i.id !== id; });
  saveDownloads(list);
  renderDownloadsList();
  refreshDownloadFolderViewIfOpen();
  showToast("Deleted");
}

// meta (optional): { displayName, posterName } - the Downloads card then shows the movie / series
// FOLDER's name + banner instead of the raw quality file's name.
function startFileDownload(fileId, fileName, meta) {
  if (guardLock(fileId)) return;
  meta = meta || {};
  logEv("download", fileName);
  var entry = {
    id: fileId, name: fileName, isFolder: false,
    status: "downloading", received: 0, total: 0, speed: 0, ts: Date.now()
  };
  if (meta.folderName) { entry.folderName = meta.folderName; entry.subPath = meta.subPath || []; }
  if (meta.displayName) entry.displayName = meta.displayName;
  if (meta.posterName) entry.posterName = meta.posterName;
  upsertDownloadEntry(entry);
  try {
    Android.downloadFile(fileId, fileName);
  } catch (e) {
    upsertDownloadEntry({ id: fileId, status: "error", errorMsg: "Download could not start" });
  }
  if (meta.folderName) prefetchDownloadPoster(meta.posterName || meta.folderName, { type: "folder", name: meta.folderName });   // show banner for the show's folder
  else prefetchDownloadPoster(meta.posterName || fileName, { type: "file", id: fileId });
  showToast("Download started: " + (meta.displayName || fileName));
  goDownloads();
}

function retryDownload(fileId) {
  var item = findDownloadEntry(fileId);
  if (!item) return;
  startFileDownload(item.id, item.name, { displayName: item.displayName, posterName: item.posterName, folderName: item.folderName, subPath: item.subPath });
}

// Header button (next to search) - downloads everything inside the folder
// that is currently open.
function downloadCurrentFolder() {
  var top = folderStack[folderStack.length - 1];
  if (!top || folderStack.length <= 1) return;
  startFolderDownload(top.id, top.name, folderStack[folderStack.length - 2]);
}

// A SEASON folder (Season 1, S02 ...) is saved INSIDE its show's download folder, so
// "Stranger Things" in Downloads holds Season 1, Season 2 ... together, like in the app.
//   returns { top: name of the Downloads folder, prefix: sub-folders to put the files in }
function seriesDlCtx(folderName, parent) {
  var pn = normalizeFolderName(parent && parent.name);
  var isCategory = !pn || /^(mydrive|home|movies|webseries|webseriess|series|tvseries|tvshows|anime|cartoon|animation)$/.test(pn);
  if (parent && !isCategory && isSeasonLikeName(folderName)) {
    return { top: parent.name, prefix: [folderName] };
  }
  return { top: folderName, prefix: [] };
}

function startFolderDownload(folderId, folderName, parent) {
  if (guardLock(folderId)) return;
  smartFolderDownload(folderId, folderName, seriesDlCtx(folderName, parent));
}

var dlPrefixPending = {};   // Downloads-folder name -> sub-folder prefix, used when the native scan reports back

function plainFolderDownload(folderId, folderName, ctx) {
  askDlLocation(function () { plainFolderDownload_(folderId, folderName, ctx); });
}

function plainFolderDownload_(folderId, folderName, ctx) {
  ctx = ctx || { top: folderName, prefix: [] };
  dlPrefixPending[ctx.top] = ctx.prefix;
  try {
    Android.downloadFolder(folderId, ctx.top);
  } catch (e) {
    showToast("Content download is not supported on this device");
    return;
  }
  prefetchDownloadPoster(ctx.top, { type: "folder", name: ctx.top });
  showToast("Scanning folder: " + folderName);
  goDownloads();
}

// Once the native folder listing is complete, a downloading entry is
// added for each file (Java itself starts downloading all of them too).
// These files are shown in the Downloads tab "folder-wise" (grouped
// inside one folder) by folderName - exactly like the folder structure
// in Drive.
function onFolderDownloadQueued(filesJson, folderName) {
  var files = [];
  try { files = JSON.parse(filesJson); } catch (e) { files = []; }
  var prefix = dlPrefixPending[folderName] || [];
  delete dlPrefixPending[folderName];
  var patches = files.map(function (f) {
    return {
      id: f.id, name: f.name, isFolder: false, folderName: folderName,
      subPath: prefix.concat(f.subPath || []),
      status: "downloading", received: 0, total: 0, speed: 0, ts: Date.now()
    };
  });
  upsertDownloadEntriesBatch(patches);
  if (viewMode === "downloads") renderDownloadsList();
}


function registerEmbedDownload(fileId, fileName, posterUrl) {
  try {
    upsertDownloadEntry({
      id: fileId,
      name: fileName,
      isFolder: false,
      status: "downloading",
      received: 0,
      total: 0,
      speed: 0,
      poster: posterUrl || "",
      ts: Date.now()
    });
    if (viewMode === "downloads") renderDownloadsList();
  } catch (e) {}
}
window.registerEmbedDownload = registerEmbedDownload;

function onDownloadProgress(fileId, receivedBytes, totalBytes, speedBytesPerSec) {
  upsertDownloadEntry({ id: fileId, status: "downloading", received: receivedBytes, total: totalBytes, speed: speedBytesPerSec });
  if (viewMode === "downloads") renderDownloadsList();
}

function onDownloadComplete(fileId) {
  try { var _it = findDownloadEntry(fileId); logEv("download_done", _it ? _it.name : fileId); } catch (e) { }
  upsertDownloadEntry({ id: fileId, status: "completed", speed: 0 });
  if (viewMode === "downloads") renderDownloadsList();
  var item = findDownloadEntry(fileId);
  showToast("Download complete: " + (item ? item.name : ""));
}

function onDownloadError(fileId, message) {
  try { var _it2 = findDownloadEntry(fileId); logEv("download_fail", (_it2 ? _it2.name : fileId) + " | " + (message || "")); } catch (e) { }
  upsertDownloadEntry({ id: fileId, status: "error", errorMsg: message || "Download failed", speed: 0 });
  if (viewMode === "downloads") renderDownloadsList();
}

function onDownloadCancelled(fileId) {
  removeDownloadEntryQuiet(fileId);
}

// Pause keeps the partial file - so unlike cancel, the row just switches
// to a "paused" state (with a Resume button) instead of disappearing.
function onDownloadPaused(fileId) {
  upsertDownloadEntry({ id: fileId, status: "paused", speed: 0 });
  if (viewMode === "downloads") renderDownloadsList();
}

function pauseSingleDownload(fileId) {
  upsertDownloadEntry({ id: fileId, status: "paused", speed: 0 }); // optimistic, native callback confirms it
  try { Android.pauseDownload(fileId); } catch (e) { /* older APK - ignore */ }
  if (viewMode === "downloads") renderDownloadsList();
}

function resumeSingleDownload(fileId) {
  var item = findDownloadEntry(fileId);
  if (!item) return;
  upsertDownloadEntry({ id: fileId, status: "downloading" });
  try {
    Android.downloadFile(item.id, item.name); // native side resumes from the .part file automatically
  } catch (e) {
    upsertDownloadEntry({ id: fileId, status: "error", errorMsg: "Could not resume" });
  }
  if (viewMode === "downloads") renderDownloadsList();
}

// "Pause" on the whole folder: every file in it that's currently
// downloading (or still waiting its turn in the native queue) is paused
// one by one - each keeps its own partial progress.
function pauseFolderDownloads(folderName) {
  var items = loadDownloads().filter(function (i) { return i.folderName === folderName; });
  items.forEach(function (item) {
    if (item.status === "downloading") pauseSingleDownload(item.id);
  });
  showToast('Paused "' + folderName + '"');
}

// "Continue"/Resume on the whole folder: every paused or failed file
// picks back up from where it stopped.
function continueFolderDownloads(folderName) {
  var items = loadDownloads().filter(function (i) { return i.folderName === folderName; });
  items.forEach(function (item) {
    if (item.status === "paused" || item.status === "error") resumeSingleDownload(item.id);
  });
  showToast('Continuing "' + folderName + '"');
}

function goDownloads() {
  closeSearch();
  pauseHeroCarousel();
  viewMode = "downloads";
  currentDownloadFolderName = null;
  currentDownloadSubPath = [];

  // Downloads are saved locally on the device, so they don't need a Google
  // login to view - if the login screen is showing (no account linked, or
  // net was down when the app opened), still let the user through to it.
  if (loginScreen && !loginScreen.classList.contains("hidden")) {
    loginScreen.classList.add("hidden");
    appRoot.classList.remove("hidden");
  }

  appRoot.classList.remove("browse-mode", "drive-browse");
  setActiveNav(navDownloads);
  homeViewEl.classList.add("hidden");
  contentEl.classList.add("hidden");
  profileViewEl.classList.add("hidden");
  requestViewEl.classList.add("hidden");
  settingsViewEl.classList.add("hidden");
  browseReturnToProfile = false;
  downloadsViewEl.classList.remove("hidden");
  // direct-link downloads are recorded natively: pull them in every time the tab opens
  try {
    if (window.Android && Android.getDirectDownloads) syncEmbedDownloads(Android.getDirectDownloads());
  } catch (e) {}
  renderDownloadsList();
}

function renderDownloadsList() {
  var list = loadDownloads();

  if (list.length === 0) {
    downloadsListEl.innerHTML = "";
    showStateScreen(downloadsListEl, "\u2B07\uFE0F", "No downloads",
      "Tap on any movie or folder and press \"Download\".");
    return;
  }

  // Files downloaded from a folder are grouped by that folder's name
  // (so it shows the same structure it had in Drive); files that were
  // downloaded directly (without a folder) are counted as standalone.
  var groups = {};
  var groupOrder = [];
  var standalone = [];

  list.forEach(function (item) {
    if (item.folderName) {
      if (!groups[item.folderName]) {
        groups[item.folderName] = [];
        groupOrder.push(item.folderName);
      }
      groups[item.folderName].push(item);
    } else {
      standalone.push(item);
    }
  });

  // Until all of a folder's files have downloaded, it shows below as
  // list-style progress rows. Once the whole folder is complete, it
  // becomes a normal folder card (just like on the home page - a 📁 icon
  // + name); tapping it opens the files inside in a poster-grid.
  var completeCardsHtml = "";
  var inProgressHtml = "";

  groupOrder.forEach(function (folderName) {
    var items = groups[folderName];
    var completedCount = items.filter(function (i) { return i.status === "completed"; }).length;
    var allDone = completedCount === items.length && items.length > 0;
    if (allDone) {
      completeCardsHtml += buildDownloadFolderCardHtml(folderName, items);
    } else {
      inProgressHtml += renderDownloadFolderGroupHtml(folderName, items, completedCount);
    }
  });

  standalone.forEach(function (item) {
    if (item.status === "completed") {
      completeCardsHtml += buildDownloadCardHtml(item);
    } else {
      inProgressHtml += renderDownloadRowHtml(item);
    }
  });

  var html = "";
  if (completeCardsHtml) {
    html += '<div class="movie-grid downloads-grid">' + completeCardsHtml + '</div>';
  }
  html += inProgressHtml;

  downloadsListEl.innerHTML = html;
  attachDownloadRowHandlers();
  attachDownloadCardHandlers(downloadsListEl);
  attachDownloadFolderCardHandlers(downloadsListEl);
  attachFolderGroupDeleteHandlers(downloadsListEl);
  lazyLoadPostersIn(downloadsListEl);
  attachPosterErrorFallback(downloadsListEl);
}

function attachFolderGroupDeleteHandlers(container) {
  container.querySelectorAll(".download-folder-header [data-remove-folder]").forEach(function (btn) {
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      openConfirmDeleteFolder(btn.getAttribute("data-remove-folder"));
    });
  });
  container.querySelectorAll(".download-folder-header [data-pause-folder]").forEach(function (btn) {
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      pauseFolderDownloads(btn.getAttribute("data-pause-folder"));
    });
  });
  container.querySelectorAll(".download-folder-header [data-continue-folder]").forEach(function (btn) {
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      continueFolderDownloads(btn.getAttribute("data-continue-folder"));
    });
  });
}

// List-style progress rows only for folders that are currently
// downloading (or failed) - completed folders don't show up here, they
// become a folder-card in the grid above.
function renderDownloadFolderGroupHtml(folderName, items, completedCount) {
  var hasActive = items.some(function (i) { return i.status === "downloading"; });
  var hasResumable = items.some(function (i) { return i.status === "paused" || i.status === "error"; });
  var html = '<div class="download-folder-group">'
    + '<div class="download-folder-header">'
    + '<div class="d-icon">\uD83D\uDCC1</div>'
    + '<div class="d-info">'
    + '<div class="d-name">' + escapeHtml(folderName) + '</div>'
    + '<div class="d-sub">' + completedCount + ' / ' + items.length + ' files complete</div>'
    + '</div>'
    + '<div class="d-header-actions">';
  if (hasActive) {
    html += '<button class="d-btn pause" data-pause-folder="' + escapeHtml(folderName) + '" title="Pause all">'
      + '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/></svg>'
      + '</button>';
  }
  if (hasResumable) {
    html += '<button class="d-btn resume" data-continue-folder="' + escapeHtml(folderName) + '" title="Continue download">'
      + '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>'
      + '</button>';
  }
  html += '<button class="d-btn remove" data-remove-folder="' + escapeHtml(folderName) + '" title="Delete entire folder">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg>'
    + '</button>'
    + '</div>'
    + '</div>'
    + '<div class="download-folder-items">';
  items.forEach(function (item) { html += renderDownloadRowHtml(item); });
  html += '</div></div>';
  return html;
}

// A fully downloaded folder becomes a normal folder-card - just like on
// the home page (poster/📁 icon + name). The poster also comes from the
// same TMDB lookup used for folders during normal browsing.
function buildDownloadFolderCardHtml(folderName, items) {
  posterUidSeq++;
  var uid = "dlfolder_u" + posterUidSeq;
  var savedPosterSrc = resolveStoredPosterSrc(loadDownloadFolderPosters()[folderName]);

  var html = '<div class="grid-card folder-card download-complete-folder-card" '
    + 'data-folder-name="' + escapeHtml(folderName) + '" tabindex="0">';
  if (savedPosterSrc) {
    html += '<img class="thumb" src="' + savedPosterSrc + '" data-fallback-icon="\uD83D\uDCC1">';
  } else {
    if (shareRemote) html += '<div class="no-poster"><div class="gi">\uD83D\uDCC1</div></div>';   // other device's list: no lookups / no saving here
    else html += '<div class="no-poster" id="' + uid + '" data-poster-query="' + escapeHtml(folderName) + '" data-persist-type="folder" data-persist-name="' + escapeHtml(folderName) + '"><div class="gi">\uD83D\uDCC1</div></div>';
  }
  html += '<button class="grid-remove-btn" data-remove-folder="' + escapeHtml(folderName) + '" title="Delete entire folder">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg></button>';
  html += '<div class="grid-name">' + escapeHtml(folderName) + '</div>';
  html += '</div>';
  return html;
}

function attachDownloadFolderCardHandlers(container) {
  container.querySelectorAll(".download-complete-folder-card").forEach(function (card) {
    var folderName = card.getAttribute("data-folder-name");
    card.addEventListener("click", function (e) {
      if (e.target.closest(".grid-remove-btn")) return;
      // A folder holding just ONE downloaded file (a movie / one episode) plays that downloaded
      // quality straight away; folders with several files open as a grid.
      var inFolder = loadDownloads().filter(function (i) { return i.folderName === folderName; });
      if (inFolder.length === 1 && inFolder[0].status === "completed" && !(inFolder[0].subPath && inFolder[0].subPath.length)) {
        playDownloadItem(inFolder[0].id, inFolder[0].name);
        return;
      }
      enterDownloadFolder(folderName);
    });

    var removeBtn = card.querySelector(".grid-remove-btn");
    if (removeBtn) {
      removeBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        openConfirmDeleteFolder(folderName);
      });
    }
  });
}

// Entering a downloaded folder from the Downloads tab - if that folder
// had subfolders inside it, the same nested structure (folder -> subfolder
// -> file) is available here too, just like Drive browsing.
var currentDownloadSubPath = []; // which subfolder we're currently inside (chain of names)

function enterDownloadFolder(folderName) {
  closeSearch();
  currentDownloadFolderName = folderName;
  currentDownloadSubPath = [];
  viewMode = "downloadFolder";
  appRoot.classList.remove("drive-browse");
  appRoot.classList.add("browse-mode");
  homeViewEl.classList.add("hidden");
  downloadsViewEl.classList.add("hidden");
  contentEl.classList.remove("hidden");
  renderDownloadFolderGrid(folderName, currentDownloadSubPath);
}

function enterDownloadSubfolder(name) {
  currentDownloadSubPath.push(name);
  renderDownloadFolderGrid(currentDownloadFolderName, currentDownloadSubPath);
}

// Go up one level - if inside a subfolder, go up a level, otherwise
// go straight to the Downloads tab. Both handleBackPress() and the
// header's back-chevron (goBackFolder) use this.
function exitDownloadFolderLevel() {
  if (currentDownloadSubPath.length > 0) {
    currentDownloadSubPath.pop();
    renderDownloadFolderGrid(currentDownloadFolderName, currentDownloadSubPath);
  } else {
    goDownloads();
  }
}

// What's at the exact level of the given subPath (folder-chain) -
// the direct files at that level, and the next subfolders inside that
// level (along with all their descendant items, so progress/completion
// can be figured out).
function getDownloadFolderLevel(folderName, subPath) {
  var allItems = loadDownloads().filter(function (i) { return i.folderName === folderName; });
  var files = [];
  var subfolderMap = {};
  var subfolderOrder = [];

  allItems.forEach(function (item) {
    var itemPath = item.subPath || [];
    for (var i = 0; i < subPath.length; i++) {
      if (itemPath[i] !== subPath[i]) return; // doesn't fall under this subPath
    }
    if (itemPath.length === subPath.length) {
      files.push(item);
    } else {
      var nextName = itemPath[subPath.length];
      if (!subfolderMap[nextName]) {
        subfolderMap[nextName] = [];
        subfolderOrder.push(nextName);
      }
      subfolderMap[nextName].push(item);
    }
  });

  return {
    files: files,
    subfolders: subfolderOrder.map(function (name) { return { name: name, items: subfolderMap[name] }; })
  };
}

function renderDownloadFolderGrid(folderName, subPath) {
  var level = getDownloadFolderLevel(folderName, subPath);
  var titleText = subPath.length > 0 ? subPath[subPath.length - 1] : folderName;

  contentEl.innerHTML = '<div class="row-header" style="padding:16px 16px 6px;"><div class="row-title">'
    + escapeHtml(titleText) + '</div>'
    + '<button class="row-seeall" id="btnDeleteWholeFolder">Delete All</button>'
    + '</div><div class="movie-grid" id="downloadFolderGrid"></div>';
  var gridEl = document.getElementById("downloadFolderGrid");

  var deleteAllBtn = document.getElementById("btnDeleteWholeFolder");
  if (deleteAllBtn) {
    deleteAllBtn.addEventListener("click", function () {
      openConfirmDeleteFolder(folderName);
    });
  }

  if (level.subfolders.length === 0 && level.files.length === 0) {
    showStateScreen(contentEl, "\uD83D\uDCED", "Empty",
      "All files in this folder have been deleted.");
    return;
  }

  var html = "";
  level.subfolders.forEach(function (sf) { html += buildDownloadSubfolderCardHtml(sf.name, sf.items); });
  level.files.forEach(function (item) { html += buildDownloadCardHtml(item); });
  gridEl.innerHTML = html;
  attachDownloadSubfolderCardHandlers(contentEl);
  attachDownloadCardHandlers(contentEl);
  lazyLoadPostersIn(contentEl);
  attachPosterErrorFallback(contentEl);
}

// Card for a subfolder inside a downloaded folder - poster/📁 icon +
// name, and if not everything inside that subfolder has downloaded yet,
// an "x/y" badge too (how many files are complete).
function buildDownloadSubfolderCardHtml(name, items) {
  posterUidSeq++;
  var uid = "dlsubfolder_u" + posterUidSeq;
  var completedCount = items.filter(function (i) { return i.status === "completed"; }).length;

  var html = '<div class="grid-card folder-card download-subfolder-card" '
    + 'data-subfolder-name="' + escapeHtml(name) + '" tabindex="0">';
  html += '<div class="no-poster"><div class="gi">\uD83D\uDCC1</div></div>';
  if (completedCount < items.length) {
    html += '<span class="badge">' + completedCount + '/' + items.length + '</span>';
  }
  html += '<div class="grid-name">' + escapeHtml(name) + '</div>';
  html += '</div>';
  return html;
}

function attachDownloadSubfolderCardHandlers(container) {
  container.querySelectorAll(".download-subfolder-card").forEach(function (card) {
    var name = card.getAttribute("data-subfolder-name");
    card.addEventListener("click", function () {
      enterDownloadSubfolder(name);
    });
  });
}

// If the user is currently inside a downloaded folder/subfolder, refresh
// that same level with fresh data after a delete. If that level is now
// empty, go up one level at a time until something is found or the root
// is reached; if the entire top-folder is now empty, send them back to
// the Downloads tab.
function refreshDownloadFolderViewIfOpen() {
  if (viewMode !== "downloadFolder" || !currentDownloadFolderName) return;
  var anyLeftInFolder = loadDownloads().some(function (i) { return i.folderName === currentDownloadFolderName; });
  if (!anyLeftInFolder) {
    goDownloads();
    return;
  }
  while (currentDownloadSubPath.length > 0) {
    var level = getDownloadFolderLevel(currentDownloadFolderName, currentDownloadSubPath);
    if (level.subfolders.length > 0 || level.files.length > 0) break;
    currentDownloadSubPath.pop();
  }
  renderDownloadFolderGrid(currentDownloadFolderName, currentDownloadSubPath);
}

// For a completed download, a card just like a normal grid-card
// (poster + name), except tapping it plays the local file directly, and
// there's a small remove button for deleting it.
function buildDownloadCardHtml(item) {
  posterUidSeq++;
  var uid = "dlposter_u" + posterUidSeq;
  var shownName = item.displayName || item.name;

  var html = '<div class="grid-card download-complete-card" '
    + 'data-id="' + item.id + '" data-name="' + escapeHtml(item.name) + '" tabindex="0">';
  var savedPosterSrc = item.posterKey ? downloadPosterUrl(item.posterKey) : resolveStoredPosterSrc(item.poster);
  if (!savedPosterSrc && item.folderName) {
    // file inside a downloaded folder -> use the FOLDER's saved banner (no separate poster lookup per file)
    savedPosterSrc = resolveStoredPosterSrc(loadDownloadFolderPosters()[item.folderName]);
  }
  if (savedPosterSrc) {
    html += '<img class="thumb" src="' + savedPosterSrc + '" data-fallback-icon="' + getFileIcon(item.name) + '">';
  } else if (item.folderName || shareRemote) {
    html += '<div class="no-poster"><div class="gi">' + getFileIcon(item.name) + '</div></div>';
  } else {
    html += '<div class="no-poster" id="' + uid + '" data-poster-query="' + escapeHtml(item.posterName || item.name) + '" data-persist-type="file" data-persist-id="' + escapeHtml(item.id) + '"><div class="gi">' + getFileIcon(item.name) + '</div></div>';
  }
  html += '<span class="badge saved">\u2713 Saved</span>';
  html += '<button class="grid-remove-btn" data-remove-id="' + item.id + '" title="Remove">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg></button>';
  html += '<div class="grid-name">' + escapeHtml(shownName) + '</div>';
  html += '</div>';
  return html;
}

// Plays a finished download - from this device, or streamed from the device we are connected to
function playDownloadItem(id, name) {
  if (shareRemote) {
    try { Android.sharePlay(shareRemote.ip, shareRemote.code, id, name); }
    catch (e) { showToast("Update the app to play from another device"); }
    return;
  }
  try { Android.playLocalFile(id, name); }
  catch (err) { Android.openFile(id, name); }
}

function attachDownloadCardHandlers(container) {
  container.querySelectorAll(".download-complete-card").forEach(function (card) {
    var id = card.getAttribute("data-id");
    var name = card.getAttribute("data-name");

    card.addEventListener("click", function (e) {
      if (e.target.closest(".grid-remove-btn")) return;
      playDownloadItem(id, name);
    });

    var removeBtn = card.querySelector(".grid-remove-btn");
    if (removeBtn) {
      removeBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        openConfirmDelete(id, name);
      });
    }
  });
}

function renderDownloadRowHtml(item) {
  var pct = (item.total > 0) ? Math.min(100, Math.round((item.received / item.total) * 100)) : 0;
  var sizeLine = (item.total > 0)
    ? formatBytes(item.received) + " / " + formatBytes(item.total)
    : formatBytes(item.received);
  var subLine;
  if (item.status === "downloading") {
    subLine = pct + "%" + (sizeLine ? " \u00B7 " + sizeLine : "")
      + (item.speed > 0 ? " \u00B7 " + formatBytes(item.speed) + "/s" : " \u00B7 Starting...");
  } else if (item.status === "paused") {
    subLine = "\u23F8\uFE0F Paused" + (sizeLine ? " \u00B7 " + pct + "% \u00B7 " + sizeLine : "");
  } else if (item.status === "completed") {
    subLine = "Download complete" + (item.total > 0 ? " \u00B7 " + formatBytes(item.total) : "");
  } else {
    subLine = "\u26A0\uFE0F " + escapeHtml(item.errorMsg || "Download failed");
  }

  var html = '<div class="download-row" data-id="' + item.id + '">'
    + '<div class="d-icon">' + getFileIcon(item.name) + '</div>'
    + '<div class="d-info">'
    + '<div class="d-name">' + escapeHtml(item.name) + '</div>'
    + '<div class="d-sub">' + subLine + '</div>';
  if (item.status === "downloading" || item.status === "paused") {
    html += '<div class="d-progress-track"><div class="d-progress-fill" style="width:' + pct + '%"></div></div>';
  }
  html += '</div>'
    + '<div class="d-actions">';

  if (item.status === "completed") {
    html += '<button class="d-btn" data-act="play" title="Play">'
      + '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>'
      + '</button>';
  } else if (item.status === "error" || item.status === "paused") {
    html += '<button class="d-btn resume" data-act="resume" title="' + (item.status === "paused" ? "Resume" : "Retry") + '">'
      + '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>'
      + '</button>';
  } else if (item.status === "downloading") {
    html += '<button class="d-btn pause" data-act="pause" title="Pause">'
      + '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/></svg>'
      + '</button>';
  }

  html += '<button class="d-btn remove" data-act="remove" title="' + (item.status === "downloading" ? "Cancel" : "Remove") + '">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg>'
    + '</button>'
    + '</div>'
    + '</div>';
  return html;
}

function attachDownloadRowHandlers() {
  downloadsListEl.querySelectorAll(".download-row").forEach(function (row) {
    var id = row.getAttribute("data-id");
    var item = findDownloadEntry(id);
    if (!item) return;

    var playBtn = row.querySelector('[data-act="play"]');
    if (playBtn) {
      playBtn.addEventListener("click", function () {
        playDownloadItem(item.id, item.name);
      });
    }

    var resumeBtn = row.querySelector('[data-act="resume"]');
    if (resumeBtn) {
      resumeBtn.addEventListener("click", function () {
        resumeSingleDownload(item.id);
      });
    }

    var pauseBtn = row.querySelector('[data-act="pause"]');
    if (pauseBtn) {
      pauseBtn.addEventListener("click", function () {
        pauseSingleDownload(item.id);
      });
    }

    row.querySelector('[data-act="remove"]').addEventListener("click", function () {
      openConfirmDelete(item.id, item.name);
    });
  });
}

// ---------- Helpers ----------
function getFileIcon(name) {
  var lower = String(name || "").toLowerCase();
  if (lower.endsWith(".mkv") || lower.endsWith(".mp4") || lower.endsWith(".avi") || lower.endsWith(".mov")) return "\uD83C\uDFAC";
  if (lower.endsWith(".mp3") || lower.endsWith(".m4a")) return "\uD83C\uDFB5";
  if (lower.endsWith(".jpg") || lower.endsWith(".png") || lower.endsWith(".jpeg")) return "\uD83D\uDDBC\uFE0F";
  if (lower.endsWith(".pdf")) return "\uD83D\uDCC4";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "\uD83C\uDF10";
  return "\uD83D\uDCE6";
}

function escapeHtml(str) {
  var div = document.createElement("div");
  div.innerText = str == null ? "" : str;
  return div.innerHTML;
}

// ==========================================================================
// APP UPDATE (PC)  -  popup app ke ANDAR hi aata hai (Windows ka alag dialog nahi)
//
// Admin panel (admin_update.html) Firebase "appconfig/pc" me version badalta hai. main.js ka updater
// (lib/updater.js - pehle jaisa hi: GitHub zip, syntax check, backup + rollback) naya version milte hi
// onPcUpdateAvailable() bulata hai. Yahan se "Update Now" dabane par Android.updateAccept() jata hai,
// "Baad me" par Android.updateLater(). Force update me popup band nahi hota (video band hone ke baad aata hai).
// States: idle -> downloading -> restarting | error
// ==========================================================================
var updOverlay = document.getElementById("updateOverlay");
var updBadge = document.getElementById("updBadge");
var updTitle = document.getElementById("updTitle");
var updDesc = document.getElementById("updDesc");
var updProgress = document.getElementById("updProgress");
var updBar = document.getElementById("updBar");
var updBarFill = document.getElementById("updBarFill");
var updPct = document.getElementById("updPct");
var updSize = document.getElementById("updSize");
var updError = document.getElementById("updError");
var updMsg = document.getElementById("updMsg");
var updBtn = document.getElementById("updBtn");
var updLater = document.getElementById("updLater");
var updNote = document.getElementById("updNote");

var updateData = null;
var updateState = "idle";
var updateForced = false;

function isUpdateScreenOpen() {
  return updOverlay.classList.contains("active");
}

function setUpdateState(state) {
  updateState = state;
  updOverlay.classList.remove("state-idle", "state-downloading", "state-ready", "state-perm", "state-error");
  updOverlay.classList.add("state-" + (state === "restarting" ? "ready" : state));
  updProgress.classList.toggle("hidden", state !== "downloading" && state !== "restarting");
  updError.classList.toggle("hidden", state !== "error");
  updMsg.classList.toggle("hidden", state !== "restarting");
  updLater.classList.toggle("hidden", updateForced || state === "downloading" || state === "restarting");
  if (state === "idle") updBtn.textContent = "Update Now";
  else if (state === "downloading") updBtn.textContent = "Downloading...";
  else if (state === "restarting") updBtn.textContent = "Restarting...";
  else if (state === "error") updBtn.textContent = "Retry";
}

function showUpdateScreen(d) {
  updateData = d;
  updateForced = d.force === true;
  updBadge.textContent = d.version ? ("Version " + d.version) : "New Update";
  updTitle.textContent = updateForced ? "Zaroori update available hai" : "Naya update available hai";
  var desc = String(d.notes || "").trim();
  if (d.current) desc = (desc ? desc + "\n\n" : "") + "Aapka version: " + d.current;
  updDesc.textContent = desc;
  updNote.textContent = updateForced
    ? "Ye update D-FLIX chalane ke liye zaroori hai"
    : "Update ke baad app khud restart hogi";
  if (!isUpdateScreenOpen()) {
    setUpdateState("idle");
    updOverlay.classList.add("active");
    setTimeout(function () { try { updBtn.focus(); } catch (e) { } }, 400);
  }
}

function hideUpdateScreen() {
  updOverlay.classList.remove("active");
  updateData = null;
}

function startUpdateDownload() {
  updError.textContent = "";
  updBar.classList.add("indeterminate");
  updBarFill.style.width = "0%";
  updPct.innerHTML = "<b>Starting...</b>";
  updSize.textContent = "";
  setUpdateState("downloading");
  try {
    Android.updateAccept();
  } catch (e) {
    onUpdateError("Update is not supported by this build");
  }
}

// main.js se: naya version mil gaya (force=true -> poochhe bina lag raha hai)
function onPcUpdateAvailable(d) {
  d = d || {};
  showUpdateScreen(d);
  if (d.force === true) { setUpdateState("downloading"); updPct.innerHTML = "<b>Waiting...</b>"; }
}

// main.js se: update ka agla step
function onPcUpdateState(state, msg) {
  if (state === "hide") { hideUpdateScreen(); return; }
  if (!isUpdateScreenOpen()) showUpdateScreen(updateData || { version: "" });
  if (state === "downloading") {
    setUpdateState("downloading");
    updBar.classList.add("indeterminate");
    updPct.innerHTML = "<b>" + (msg || "Downloading...") + "</b>";
    updSize.textContent = "";
  } else if (state === "installing") {
    setUpdateState("downloading");
    updBar.classList.remove("indeterminate");
    updBarFill.style.width = "85%";
    updPct.innerHTML = "<b>" + (msg || "Installing...") + "</b>";
  } else if (state === "restarting") {
    setUpdateState("restarting");
    updBar.classList.remove("indeterminate");
    updBarFill.style.width = "100%";
    updPct.innerHTML = "<b>100%</b>";
    updMsg.textContent = msg || "Update lag gaya - app restart ho rahi hai...";
  } else if (state === "error") {
    onUpdateError(msg);
  }
}

function onUpdateError(msg) {
  updError.textContent = msg || "Update fail ho gaya";
  setUpdateState("error");
}

updBtn.addEventListener("click", function () {
  if (updateState === "idle" || updateState === "error") startUpdateDownload();
});
updLater.addEventListener("click", function () {
  if (updateForced) return;
  try { Android.updateLater(); } catch (e) { }
  hideUpdateScreen();
});


// ==========================================================================
// PROFILE: HISTORY + RESUME POPUP + WEB-SERIES AUTO-NEXT
//
//  * Every played movie / web-series is saved natively (HistoryStore.java) and
//    listed in Profile > History, with the Request form below it.
//  * MOVIE  -> if it was stopped midway: popup "Resume" / "Play from start".
//  * SERIES -> tapping it in History continues automatically from where you
//              stopped (or the next episode if that one was finished).
//              Picking an episode by hand while another one is "in progress"
//              shows a popup: "Resume <last episode>" or "Play <chosen one>".
//  * SERIES -> when an episode ends, PlayerActivity starts the next one by itself
//              (movies never auto-continue).
// A "web series" = anything under the Drive folder named "Web Series".
// ==========================================================================

var profileViewEl = document.getElementById("profileView");
var requestViewEl = document.getElementById("requestView");
var settingsViewEl = document.getElementById("settingsView");
var pfNameEl = document.getElementById("pfNameEl");
var historyListEl = document.getElementById("historyList");
var navProfile = document.getElementById("navProfile");
var resumeOverlay = document.getElementById("resumeOverlay");
var openingOverlay = document.getElementById("openingOverlay");
var rpRingFg = document.getElementById("rpRingFg");
var rpRingEl = document.getElementById("rpRing");

var folderInfoCache = {};   // startId -> { isSeries, parentId, seriesTitle } | null
var episodesCache = {};     // parentId -> { ts, eps }
var EPISODES_TTL_MS = 120000;
var openingTimer = null;
var resumeCloseTimer = null;

function goProfile() {
  closeSearch();
  pauseHeroCarousel();
  viewMode = "profile";
  if (loginScreen && !loginScreen.classList.contains("hidden")) {
    loginScreen.classList.add("hidden");
    appRoot.classList.remove("hidden");
  }
  appRoot.classList.remove("browse-mode", "drive-browse");
  setActiveNav(navProfile);
  homeViewEl.classList.add("hidden");
  contentEl.classList.add("hidden");
  downloadsViewEl.classList.add("hidden");
  requestViewEl.classList.add("hidden");
  settingsViewEl.classList.add("hidden");
  profileViewEl.classList.remove("hidden");
  renderHistory();
  renderProfileName();
  try { window.scrollTo(0, 0); } catch (e) { }
}

// ---------- Family Mode (Profile > Settings) - ON by default ----------
function renderFamilyMode() {
  var on = true;
  try { on = Android.getFamilyMode() !== false; } catch (e) { }
  var sw = document.getElementById("fmSwitch");
  if (sw) sw.classList.toggle("on", on);
}

function toggleFamilyMode() {
  var on = true;
  try { on = Android.getFamilyMode() !== false; } catch (e) { }
  try { Android.setFamilyMode(!on); } catch (e) { }
  renderFamilyMode();
}


// Shows the signed-in user's own name (entered on first launch) instead of
// a generic "My Profile" label.
function renderProfileName() {
  var n = "";
  try { n = String(Android.getUserName() || "").trim(); } catch (e) { }
  pfNameEl.textContent = n || "My Profile";
}

// ---------- Request page (its own screen now, opened from Profile) ----------
function openRequestPage() {
  viewMode = "request";
  profileViewEl.classList.add("hidden");
  requestViewEl.classList.remove("hidden");
  try { window.scrollTo(0, 0); } catch (e) { }
}

function closeRequestPage() {
  goProfile();
}

// ---------- Settings page (opened from Profile) ----------
var dlLocOpen = false;

function setInt_(k, v) { try { Android.setSettingInt(k, v | 0); } catch (e) { } }
function getInt_(k, d) { try { return Android.getSettingInt(k, d); } catch (e) { return d; } }
function setBool_(k, v) { try { Android.setSettingBool(k, !!v); } catch (e) { } }
function getBool_(k, d) { try { return Android.getSettingBool(k, d); } catch (e) { return d; } }

var SET_QUALITY = [[0, "Ask every time"], [480, "480p"], [720, "720p"], [1080, "1080p"]];
var SETTINGS_SECTIONS = [
  { title: "Online", rows: [
    { id: "online", type: "toggle", key: "p_online", def: true, label: "Online Server", hint: "ON: TMDB se online dekho. OFF: sirf Drive" }
  ] },
  { title: "Player", rows: [
    { id: "speed", type: "choice", key: "p_speed", def: 100, label: "Playback speed", items: [[50, "0.5x"], [75, "0.75x"], [100, "1x (Normal)"], [125, "1.25x"], [150, "1.5x"], [200, "2x"]], hint: "Video kis speed se shuru ho (Android 6+)" },
    { id: "boost", type: "choice", key: "p_boost", def: 0, label: "Audio boost", items: [[0, "Off"], [600, "Low"], [1200, "Medium"], [1800, "High"], [2400, "Max"]], hint: "Dheemi awaaz wali video ko tez kare" },
    { id: "wq", type: "choice", key: "p_wq", def: 0, label: "Watch quality", items: SET_QUALITY, hint: "Play dabate hi is quality me chalega" },
    { id: "autoplay", type: "toggle", key: "p_autoplay", def: true, label: "Autoplay next episode", hint: "Episode khatam hote hi agla chalu" },
    { id: "skip", type: "choice", key: "p_skip", def: 10, label: "Skip duration", items: [[5, "5 seconds"], [10, "10 seconds"], [15, "15 seconds"], [30, "30 seconds"]], hint: "Double tap aur remote ke -/+ ke liye" },
    { id: "subtitle", type: "subtitle", label: "Subtitle", hint: "Size, color and background" },
    { id: "aspect", type: "choice", key: "p_aspect", def: 0, label: "Default aspect", items: [[0, "Fit"], [1, "Fill (crop)"], [2, "Stretch"]] },
    { id: "gest", type: "toggle", key: "p_gestures", def: true, label: "Swipe gestures", hint: "Brightness, volume aur seek swipe" },
    { id: "resume", type: "toggle", key: "p_resume", def: true, label: "Resume popup", hint: "Off = video bina pooche wahin se resume hoga" }
  ] },
  { title: "Downloads", rows: [
    { id: "dlq", type: "choice", key: "dl_q", def: 0, label: "Default download quality", items: SET_QUALITY, hint: "Chuni quality par seedha download shuru" },
    { id: "dlloc", type: "link", label: "Download location", hint: "Folder khud likh ke add karo, kai bhi rakh sakte ho" }
  ] }
];

var SUBTITLE_OPTS = [
  { key: "p_sub_size", def: 20, label: "Size", items: [[16, "Small"], [20, "Medium"], [26, "Large"], [32, "Extra large"]] },
  { key: "p_sub_color", def: -1, label: "Color", items: [[-1, "White"], [(0xFFFFEB3B | 0), "Yellow"], [(0xFF00E5FF | 0), "Cyan"], [(0xFF76FF03 | 0), "Green"]] },
  { key: "p_sub_bg", def: 1, label: "Background", items: [[0, "Off"], [1, "Normal"], [2, "Dark"]] }
];

function setItemName_(o) {
  var cur = getInt_(o.key, o.def), nm = String(cur);
  o.items.forEach(function (it) { if (it[0] === cur) nm = it[1]; });
  return nm;
}

function subtitleSummary_() {
  return SUBTITLE_OPTS.map(setItemName_).join(" \u00B7 ");
}

function setChev_() {
  return '<span class="pf-menu-row-chev"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><path d="M9 6l6 6-6 6"/></svg></span>';
}

function activeLocLabel_() {
  try {
    var info = JSON.parse(Android.getStorageInfo());
    for (var i = 0; i < info.locations.length; i++) if (info.locations[i].active) return info.locations[i].isDefault ? "Phone" : info.locations[i].path;
  } catch (e) { }
  return "Phone";
}

function renderSettingsList() {
  var host = document.getElementById("settingsList");
  if (!host) return;
  host.innerHTML = "";
  SETTINGS_SECTIONS.forEach(function (sec) {
    var h = document.createElement("div");
    h.className = "pf-section-head";
    h.style.marginTop = "22px";
    h.innerHTML = '<div class="pf-section-title"></div>';
    h.firstChild.textContent = sec.title;
    host.appendChild(h);
    sec.rows.forEach(function (r) {
      var b = document.createElement("button");
      b.className = "pf-menu-row";
      b.setAttribute("tabindex", "0");
      var txt = '<span class="pf-menu-row-text"></span>';
      var tail = "";
      if (r.type === "toggle") {
        tail = '<span class="fm-switch' + (getBool_(r.key, r.def) ? " on" : "") + '"><span class="fm-knob"></span></span>';
      } else if (r.type === "choice") {
        tail = '<span class="set-val"></span>' + setChev_();
      } else {
        tail = '<span class="set-val"></span>' + setChev_();
      }
      b.innerHTML = txt + tail;
      var t = b.querySelector(".pf-menu-row-text");
      t.textContent = r.label;
      if (r.hint) {
        var sub = document.createElement("span");
        sub.className = "set-sub";
        sub.textContent = r.hint;
        t.appendChild(document.createElement("br"));
        t.appendChild(sub);
      }
      var val = b.querySelector(".set-val");
      if (val) {
        if (r.type === "choice") {
          var cur = getInt_(r.key, r.def), nm = String(cur);
          r.items.forEach(function (it) { if (it[0] === cur) nm = it[1]; });
          val.textContent = nm;
        } else if (r.type === "subtitle") {
          val.textContent = subtitleSummary_();
        } else {
          val.textContent = activeLocLabel_();
        }
      }
      b.addEventListener("click", function () {
        if (r.type === "toggle") {
          setBool_(r.key, !getBool_(r.key, r.def));
          renderSettingsList();
        } else if (r.type === "choice") {
          openSettingChoice(r);
        } else if (r.type === "subtitle") {
          openSubtitleSettings();
        } else {
          openDlLocPanel();
        }
      });
      host.appendChild(b);
    });
  });
}

// ---- Settings bottom sheet (Subtitle options + choice lists) ----
var setSheetCloseTimer = null;
var setSheetLevel = "";   // "subtitle" | "choice-sub" (choice inside Subtitle) | "choice"

function openSetSheet_() {
  var ov = document.getElementById("setSheetOverlay");
  clearTimeout(setSheetCloseTimer);
  ov.classList.remove("closing");
  ov.classList.add("active");
}

function closeSetSheet() {
  var ov = document.getElementById("setSheetOverlay");
  if (!ov.classList.contains("active")) return;
  ov.classList.add("closing");
  clearTimeout(setSheetCloseTimer);
  setSheetCloseTimer = setTimeout(function () { ov.classList.remove("active", "closing"); }, 180);
  setSheetLevel = "";
}

// Android / TV back: choices inside Subtitle go back to the Subtitle list, otherwise close
function setSheetBack() {
  if (setSheetLevel === "choice-sub") { openSubtitleSettings(); return; }
  closeSetSheet();
}

function setSheetHead_(title, showBack) {
  document.getElementById("setSheetTitle").textContent = title;
  document.getElementById("setSheetBack").style.display = showBack ? "" : "none";
}

function colorCss_(c) {
  var h = ((c >>> 0) & 0xFFFFFF).toString(16);
  while (h.length < 6) h = "0" + h;
  return "#" + h;
}

function updateSubPreview_() {
  var box = document.getElementById("setSheetPreview");
  var sp = box.firstChild;
  var size = getInt_("p_sub_size", 20), col = getInt_("p_sub_color", -1), bg = getInt_("p_sub_bg", 1);
  sp.style.fontSize = Math.round(size * 0.85) + "px";
  sp.style.color = colorCss_(col);
  sp.style.background = bg === 0 ? "transparent" : (bg === 2 ? "rgba(0,0,0,0.75)" : "rgba(0,0,0,0.41)");
}

function addSheetRow_(body, o) {
  var b = document.createElement("button");
  b.className = "set-opt" + (o.selected ? " sel" : "");
  b.setAttribute("tabindex", "0");
  var html = "";
  if (o.swatch) html += '<span class="so-swatch"></span>';
  html += '<span class="so-label"></span>';
  if (o.value !== undefined) html += '<span class="so-val"></span><span class="so-chev"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><path d="M9 6l6 6-6 6"/></svg></span>';
  else html += '<span class="so-radio"></span>';
  b.innerHTML = html;
  b.querySelector(".so-label").textContent = o.label;
  if (o.value !== undefined) b.querySelector(".so-val").textContent = o.value;
  if (o.swatch) b.querySelector(".so-swatch").style.background = o.swatch;
  b.addEventListener("click", o.onClick);
  body.appendChild(b);
}

// Subtitle: one sheet with a live preview and Size / Color / Background rows
function openSubtitleSettings() {
  setSheetLevel = "subtitle";
  setSheetHead_("Subtitle", false);
  document.getElementById("setSheetPreview").style.display = "";
  updateSubPreview_();
  var body = document.getElementById("setSheetBody");
  body.innerHTML = "";
  SUBTITLE_OPTS.forEach(function (o) {
    addSheetRow_(body, { label: o.label, value: setItemName_(o), onClick: function () { openSettingChoice(o, true); } });
  });
  openSetSheet_();
}

// A list of choices with a radio dot. inSub = opened from the Subtitle sheet (comes back there after picking)
function openSettingChoice(r, inSub) {
  var cur = getInt_(r.key, r.def);
  setSheetLevel = inSub ? "choice-sub" : "choice";
  setSheetHead_(r.label, !!inSub);
  var pv = document.getElementById("setSheetPreview");
  pv.style.display = inSub ? "" : "none";
  if (inSub) updateSubPreview_();
  var body = document.getElementById("setSheetBody");
  body.innerHTML = "";
  r.items.forEach(function (it) {
    addSheetRow_(body, {
      label: it[1], selected: it[0] === cur,
      swatch: r.key === "p_sub_color" ? colorCss_(it[0]) : null,
      onClick: function () {
        setInt_(r.key, it[0]);
        renderSettingsList();
        if (inSub) openSubtitleSettings(); else closeSetSheet();
      }
    });
  });
  openSetSheet_();
}

function fmtUsage_(n) { return formatBytes(n || 0); }

function renderStorageUsage() {
  var host = document.getElementById("storageUsage");
  if (!host) return;
  var info = null;
  try { info = JSON.parse(Android.getStorageInfo()); } catch (e) { }
  if (!info) { host.innerHTML = '<div class="set-usage-row"><span>Storage info nahi mili</span><span></span></div>'; return; }
  var html = '<div class="set-usage-row"><span>Downloads</span><span>' + fmtUsage_(info.downloads) + '</span></div>'
    + '<div class="set-usage-row"><span>App cache</span><span>' + fmtUsage_(info.cache) + '</span></div>';
  var l0 = info.locations[0];
  if (l0 && l0.total) html += '<div class="set-usage-row"><span>Phone free space</span><span>' + fmtUsage_(l0.free) + ' / ' + fmtUsage_(l0.total) + '</span></div>';
  if (info.locations.length > 1) {
    info.locations.forEach(function (l) {
      html += '<div class="set-usage-row"><span>' + (l.isDefault ? "Phone (app folder)" : "Custom") + '</span><span>' + fmtUsage_(l.used) + '</span></div>'
        + (l.isDefault ? "" : '<div class="set-usage-loc"></div>');
    });
  }
  host.innerHTML = html;
  var locs = host.querySelectorAll(".set-usage-loc"), k = 0;
  info.locations.forEach(function (l) { if (!l.isDefault && locs[k]) locs[k++].textContent = l.dir; });
}

var SET_PANELS = { main: "settingsMain", dlloc: "dlLocPanel", history: "historyPanel", about: "aboutPanel", policy: "policyPanel" };
var curSetPanel = "main";

function showSetPanel(name, title) {
  Object.keys(SET_PANELS).forEach(function (k) {
    document.getElementById(SET_PANELS[k]).classList.toggle("hidden", k !== name);
  });
  document.getElementById("settingsTitle").textContent = title;
  curSetPanel = name;
  dlLocOpen = (name === "dlloc");
  try { window.scrollTo(0, 0); } catch (e) { }
}

function openSettingsPage() {
  viewMode = "settings";
  profileViewEl.classList.add("hidden");
  settingsViewEl.classList.remove("hidden");
  showSetPanel("main", "Settings");
  renderFamilyMode();
  renderSettingsList();
  renderStorageUsage();
}

function openHistoryPage() {
  viewMode = "history";
  profileViewEl.classList.add("hidden");
  settingsViewEl.classList.remove("hidden");
  showSetPanel("history", "History");
  renderHistory();
}

function openAboutPage() {
  viewMode = "about";
  profileViewEl.classList.add("hidden");
  settingsViewEl.classList.remove("hidden");
  showSetPanel("about", "About");
  var v = "";
  try { v = String(Android.getAppVersionName() || ""); } catch (e) { }
  document.getElementById("aboutVer").textContent = v ? "Version " + v : "";
  document.getElementById("aboutVer2").textContent = v || "-";
}

function closeSettingsPage() {
  goProfile();
}

// Back arrow: location sub-page -> Settings, everything else -> Profile
function settingsBack() {
  if (dlLocOpen) { openSettingsPage(); return; }
  if (curSetPanel === "policy") { openAboutPage(); return; }
  closeSettingsPage();
}


// ---------- About > Privacy Policy / Terms & Conditions ----------
var POLICY_TEXT = {
  privacy: { title: "Privacy Policy", sections: [
    ["Introduction", "Welcome to D-FLIX. We respect your privacy and are committed to protecting it. This Privacy Policy explains how the app handles your information. By using the app, you agree to this policy."],
    ["Information We Collect", "We may collect basic information that you provide, such as your name, and basic device information (such as device model and app version) that helps the app work properly."],
    ["How We Use Information", "Information is used to provide and maintain the app, improve its performance and your experience, fix problems, and send important notices about the service."],
    ["Data Stored on Your Device", "Your settings, watch history, playback progress and downloaded files are stored on your device. You can clear them at any time from the app, or by clearing the app data or uninstalling the app."],
    ["Permissions", "The app may ask for permissions such as Internet access to stream content and Storage access to save downloads in the folder you choose. You can manage permissions anytime from your device settings."],
    ["Third-Party Services", "Content is delivered through Google Drive. Your use of such services is also subject to their own terms and privacy policies."],
    ["Data Security", "We take reasonable steps to protect your information. However, no method of storage or transmission is completely secure, so we cannot guarantee absolute security."],
    ["Children's Privacy", "The app is not intended for children under 13, and we do not knowingly collect information from them."],
    ["Changes to This Policy", "We may update this Privacy Policy from time to time. Continued use of the app after changes means you accept the updated policy."]
  ] },
  terms: { title: "Terms & Conditions", sections: [
    ["Acceptance of Terms", "By downloading or using D-FLIX, you agree to these Terms & Conditions. If you do not agree, please do not use the app."],
    ["Use of the App", "The app is provided for your personal, non-commercial use only. You agree to use it lawfully and not to misuse it, interfere with its operation, or attempt to gain unauthorized access."],
    ["Content", "All content available through the app belongs to its respective owners. You are responsible for how you use and download content, and for following the copyright laws of your country."],
    ["Downloads", "Downloaded files are saved on your device. You are responsible for the storage space and for the safekeeping of those files."],
    ["Restrictions", "You may not copy, modify, sell, distribute or reverse engineer the app or any part of it, except where the law allows."],
    ["Availability", "We may update, change, suspend or discontinue any part of the app at any time, with or without notice. We do not guarantee that the app will always be available or error-free."],
    ["Limitation of Liability", "The app is provided \"as is\" without warranties of any kind. To the extent permitted by law, we are not liable for any loss or damage arising from your use of the app."],
    ["Termination", "We may suspend or end your access to the app if you violate these terms."],
    ["Changes to These Terms", "We may revise these Terms from time to time. Continued use of the app after changes means you accept the revised Terms."]
  ] }
};

function openPolicyPage(kind) {
  var d = POLICY_TEXT[kind] || POLICY_TEXT.privacy;
  viewMode = "about";
  profileViewEl.classList.add("hidden");
  settingsViewEl.classList.remove("hidden");
  showSetPanel("policy", d.title);
  var host = document.getElementById("policyBody");
  host.innerHTML = "";
  d.sections.forEach(function (sec) {
    var h = document.createElement("h3");
    h.textContent = sec[0];
    var p = document.createElement("p");
    p.textContent = sec[1];
    host.appendChild(h);
    host.appendChild(p);
  });
}

// ---------- Ask where to save when there are 2+ download locations ----------
function askDlLocation(proceed) {
  var info = null;
  try { info = JSON.parse(Android.getStorageInfo()); } catch (e) { }
  if (!info || !info.locations || info.locations.length < 2) { proceed(); return; }
  showResumePopup({
    badge: "SAVE TO", title: "Kaha save karna hai?", sub: "Download ke liye location chuno", pct: null,
    options: info.locations.map(function (l) {
      return {
        primary: !!l.active, icon: "download",
        label: l.isDefault ? "Phone (app folder)" : l.path,
        sub: (l.total ? formatBytes(l.free) + " free" : "") + (l.active ? (l.total ? " \u00B7 " : "") + "Last used" : ""),
        onClick: function () {
          try { Android.setActiveDownloadLocation(l.path); } catch (e) { }
          proceed();
        }
      };
    })
  });
}

// ---------- Settings > Download location ----------
function openDlLocPanel() {
  showSetPanel("dlloc", "Download location");
  dlLocMsg_("", false);
  renderDlLocList();
}

function dlLocMsg_(t, err) {
  var m = document.getElementById("dlLocMsg");
  m.textContent = t || "";
  m.classList.toggle("err", !!err);
}

function renderDlLocList() {
  var host = document.getElementById("dlLocList");
  host.innerHTML = "";
  var info = null;
  try { info = JSON.parse(Android.getStorageInfo()); } catch (e) { }
  if (!info) return;
  info.locations.forEach(function (l) {
    var b = document.createElement("button");
    b.className = "pf-menu-row loc-row";
    b.setAttribute("tabindex", "0");
    b.innerHTML = '<span class="pf-menu-row-text"><span class="loc-name"></span><span class="loc-badge"></span><br><span class="set-sub loc-path"></span></span>';
    b.querySelector(".loc-name").textContent = l.isDefault ? "Phone (app folder)" : l.path;
    var badge = b.querySelector(".loc-badge");
    if (l.active) badge.textContent = "Active"; else badge.style.display = "none";
    b.querySelector(".loc-path").textContent = l.dir + " \u00B7 " + fmtUsage_(l.used) + " used" + (l.total ? " \u00B7 " + fmtUsage_(l.free) + " free" : "");
    b.addEventListener("click", function () {
      try { Android.setActiveDownloadLocation(l.path); } catch (e) { }
      showToast("Naye downloads yaha save honge");
      renderDlLocList();
    });
    host.appendChild(b);
    if (!l.isDefault) {
      var d = document.createElement("button");
      d.className = "loc-del";
      d.setAttribute("tabindex", "0");
      d.textContent = "Remove";
      d.style.margin = "-4px 0 12px 16px";
      d.addEventListener("click", function () { confirmRemoveLoc(l); });
      host.appendChild(d);
    }
  });
}

function confirmRemoveLoc(l) {
  showResumePopup({
    badge: "REMOVE", title: "Ye location hata dein?", sub: l.path + " \u2014 is folder ki downloaded files app me nahi dikhengi (files phone me rahengi).", pct: null,
    options: [
      { primary: false, icon: "restart", label: "Cancel", sub: "", onClick: function () { } },
      { primary: true, icon: "list", label: "Remove", sub: "", onClick: function () {
        try { Android.removeDownloadLocation(l.path); } catch (e) { }
        renderDlLocList();
      } }
    ]
  });
}

function pickDlFolder() {
  dlLocMsg_("File manager khul raha hai...", false);
  try { Android.pickDownloadFolder(); } catch (e) { dlLocMsg_("Ye feature is device par available nahi", true); }
}

// called from MainActivity after the folder pick: {r: OK|CANCEL|ERR, msg, path}
function onDlFolderPicked(json) {
  var o = {};
  try { o = JSON.parse(json); } catch (e) { }
  if (o.r === "OK") {
    dlLocMsg_("Location add ho gayi. Use active karne ke liye us par tap karo.", false);
    renderDlLocList();
  } else if (o.r === "CANCEL") {
    dlLocMsg_("", false);
  } else {
    dlLocMsg_(o.msg || "Folder add nahi ho paya", true);
  }
}

// Called from MainActivity.onResume (e.g. coming back from the player)
function onAppResumed() {
  if (viewMode === "profile" || viewMode === "history") renderHistory();
}

// ---------- small helpers ----------
function fmtTime(ms) {
  var t = Math.max(0, Math.floor((ms || 0) / 1000));
  var h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  function p(n) { return n < 10 ? "0" + n : "" + n; }
  return h > 0 ? h + ":" + p(m) + ":" + p(sec) : m + ":" + p(sec);
}

function cleanTitle(name) {
  return (name || "").replace(/\.[a-z0-9]{2,4}$/i, "");
}

function getPlayStateSafe(id) {
  try { return JSON.parse(Android.getPlayState(id)); } catch (e) { return { pos: 0, dur: 0, done: false }; }
}

function getHistorySafe() {
  try { return JSON.parse(Android.getHistory() || "[]"); } catch (e) { return []; }
}

function findHistoryEntry(key) {
  var list = getHistorySafe();
  for (var i = 0; i < list.length; i++) if (list[i].key === key) return list[i];
  return null;
}

function showOpening(on) {
  clearTimeout(openingTimer);
  if (!on) { openingOverlay.classList.remove("active"); return; }
  // only show the spinner if it takes a moment (no flicker on quick loads)
  openingTimer = setTimeout(function () { openingOverlay.classList.add("active"); }, 250);
  // safety net: never leave the spinner stuck
  setTimeout(function () { openingOverlay.classList.remove("active"); }, 15000);
}

// ---------- Drive lookups (series detection + episode list) ----------
function resolveFolderInfo(fileId, parentHint, cb) {
  var startId = parentHint || fileId;
  if (folderInfoCache.hasOwnProperty(startId)) { cb(folderInfoCache[startId]); return; }

  var done = false;
  var failTimer = setTimeout(function () { if (!done) { done = true; cb(null); } }, 8000);
  var cbName = registerTempCallback(function (res) {
    if (done) return;
    done = true;
    clearTimeout(failTimer);
    if (!res || res.error || !res.chain || res.chain.length === 0) { cb(null); return; }
    var chain = res.chain;
    var parent = chain[0];
    // A category folder ("Web Series", "Anime", "Cartoon", "Animation" ...) somewhere above the
    // file's folder -> the file's folder is one show, so its files are episodes.
    // (a file lying directly inside the category folder itself is not an episode list)
    var isSeries = false;
    for (var i = 0; i < chain.length; i++) {
      if (/series|anime|cartoon|animation/.test(normalizeFolderName(chain[i].name))) { isSeries = (i > 0); break; }
    }
    if (/season/.test(normalizeFolderName(parent.name))) isSeries = true;
    var title = parent.name;
    if (/season|^s\d+$/i.test((parent.name || "").trim()) && chain[1]) title = chain[1].name + " - " + parent.name;
    var info = { isSeries: isSeries, parentId: parent.id, seriesTitle: title };
    folderInfoCache[startId] = info;
    cb(info);
  });
  try { Android.getFolderChain(startId, cbName); } catch (e) { done = true; clearTimeout(failTimer); cb(null); }
}

function fetchEpisodes(parentId, cb) {
  var c = episodesCache[parentId];
  if (c && Date.now() - c.ts < EPISODES_TTL_MS) { cb(c.eps); return; }
  var done = false;
  var failTimer = setTimeout(function () { if (!done) { done = true; cb(null); } }, 10000);
  var cbName = registerTempCallback(function (data) {
    if (done) return;
    done = true;
    clearTimeout(failTimer);
    if (!data || data.error || !data.files) { cb(null); return; }
    var eps = [];
    data.files.forEach(function (f) {
      if (f.mimeType !== "application/vnd.google-apps.folder" && isVideoFile(f.name)) eps.push({ id: f.id, name: f.name });
    });
    // no plain video files, only folders -> every folder is one multi-quality episode (1080p/720p/480p inside)
    if (eps.length === 0) {
      data.files.forEach(function (f) {
        if (f.mimeType === "application/vnd.google-apps.folder") eps.push({ id: f.id, name: f.name, multi: true });
      });
    }
    episodesCache[parentId] = { ts: Date.now(), eps: eps };
    cb(eps);
  });
  try { Android.listFiles(parentId, cbName); } catch (e) { done = true; clearTimeout(failTimer); cb(null); }
}

var episodeFoldersCache = {};
function fetchEpisodeFolders(parentId, cb) {
  var c = episodeFoldersCache[parentId];
  if (c && Date.now() - c.ts < EPISODES_TTL_MS) { cb(c.eps); return; }
  var done = false;
  var failTimer = setTimeout(function () { if (!done) { done = true; cb(null); } }, 10000);
  var cbName = registerTempCallback(function (data) {
    if (done) return;
    done = true;
    clearTimeout(failTimer);
    if (!data || data.error || !data.files) { cb(null); return; }
    var eps = [];
    data.files.forEach(function (f) {
      if (f.mimeType === "application/vnd.google-apps.folder") eps.push({ id: f.id, name: f.name, multi: true });
    });
    episodeFoldersCache[parentId] = { ts: Date.now(), eps: eps };
    cb(eps);
  });
  try { Android.listFiles(parentId, cbName); } catch (e) { done = true; clearTimeout(failTimer); cb(null); }
}

function indexOfEp(eps, id) {
  for (var i = 0; i < eps.length; i++) if (eps[i].id === id) return i;
  return -1;
}

// ---------- launching the native player ----------
function launchMovie(id, name) {
  var meta = { htype: "movie", hkey: id, htitle: cleanTitle(name), hparent: "" };
  try { Android.openFileEx(id, name, JSON.stringify(meta)); }
  catch (e) { Android.openFile(id, name); }  // older APK
}

function launchSeriesEpisode(eps, idx, seriesTitle, parentId, prefH) {
  var ep = eps[idx];
  if (ep && ep.multi) {
    // multi-quality episode: same quality as chosen before (or the closest one)
    var h = prefH || getQualityPref(parentId);
    showOpening(true);
    resolveMultiJs(ep.id, h, function (res) {
      showOpening(false);
      if (!res) { showToast("Couldn't load this episode - check your internet connection"); return; }
      var list2 = [];
      for (var j = 0; j < eps.length; j++) list2.push({ id: eps[j].id, name: eps[j].name, multi: !!eps[j].multi });
      var meta2 = { htype: "series", hkey: parentId, htitle: seriesTitle, hparent: parentId, playlist: list2, pindex: idx,
                    mq: { sid: ep.id, h: res.height, variants: res.variants, fname: res.fileName } };
      try { if (res.height) Android.setQualityPref(parentId, res.height); } catch (e) { }
      Android.openFileEx(res.fileId, ep.name, JSON.stringify(meta2));
    });
    return;
  }
  var list = [];
  for (var i = 0; i < eps.length; i++) list.push({ id: eps[i].id, name: eps[i].name, multi: !!eps[i].multi });
  var meta = { htype: "series", hkey: parentId, htitle: seriesTitle, hparent: parentId, playlist: list, pindex: idx };
  try { Android.openFileEx(eps[idx].id, eps[idx].name, JSON.stringify(meta)); }
  catch (e) { Android.openFile(eps[idx].id, eps[idx].name); }
}

// ---------- entry point for every "Play" ----------
function looksLikeEpisode(name) {
  return /s\d{1,2}\s*[._ -]?\s*e\d{1,3}|\bep(isode)?[\s._-]*\d{1,3}\b|\be\d{2,3}\b/i.test(name || "");
}

function playVideo(id, name, parentHint) {
  if (guardLock(id)) return;
  showOpening(true);
  resolveFolderInfo(id, parentHint, function (info) {
    // folder couldn't be read / isn't a known series folder: a name like "S01E04" or "Episode 4" still counts
    if (info && !info.isSeries && looksLikeEpisode(name)) info = { isSeries: true, parentId: info.parentId, seriesTitle: info.seriesTitle };
    if (!info || !info.isSeries) { showOpening(false); playMovieWithChoice(id, name); return; }

    fetchEpisodes(info.parentId, function (eps) {
      showOpening(false);
      if (!eps) { launchMovie(id, name); return; }   // couldn't read the folder - just play the file
      var idx = indexOfEp(eps, id);
      if (idx < 0) { eps = [{ id: id, name: name }]; idx = 0; }
      handleSeriesPlay(info, eps, idx);
    });
  });
}

function playMovieWithChoice(id, name) {
  var st = getPlayStateSafe(id);
  if (st.pos > 5000 && !st.done) {
    showResumePopup({
      badge: "MOVIE",
      title: cleanTitle(name),
      sub: "You stopped at " + fmtTime(st.pos) + (st.dur > 0 ? " of " + fmtTime(st.dur) : ""),
      pct: st.dur > 0 ? st.pos / st.dur : 0.0,
      options: [
        { primary: true, icon: "play", label: "Resume", sub: "Continue from " + fmtTime(st.pos), onClick: function () { launchMovie(id, name); } },
        { icon: "restart", label: "Play from start", sub: "Start the movie again", onClick: function () { try { Android.clearPlayState(id); } catch (e) { } launchMovie(id, name); } }
      ]
    });
  } else {
    launchMovie(id, name);
  }
}

function handleSeriesPlay(info, eps, idx) {
  var chosen = eps[idx];
  var hist = findHistoryEntry(info.parentId);

  // A different episode is "in progress" (or was just finished) -> let the user decide
  if (hist && hist.lastId !== chosen.id) {
    var li = indexOfEp(eps, hist.lastId);
    var ci = -1, subTxt = "";
    if (li >= 0) {
      if (hist.done) {
        if (li + 1 < eps.length) { ci = li + 1; subTxt = "Next episode · starts from the beginning"; }
      } else if (hist.pos > 5000) {
        ci = li; subTxt = "Continue from " + fmtTime(hist.pos);
      }
    }
    if (ci >= 0 && ci !== idx) {
      var cont = eps[ci];
      showResumePopup({
        badge: "WEB SERIES",
        title: info.seriesTitle,
        sub: "Last time you were watching: " + cleanTitle(hist.lastName),
        pct: (!hist.done && hist.dur > 0) ? hist.pos / hist.dur : null,
        options: [
          { primary: true, icon: "play", label: "Resume", sub: cleanTitle(cont.name) + " · " + subTxt, onClick: function () { launchSeriesEpisode(eps, ci, info.seriesTitle, info.parentId); } },
          { icon: "list", label: "Play selected", sub: cleanTitle(chosen.name), onClick: function () { launchSeriesEpisode(eps, idx, info.seriesTitle, info.parentId); } }
        ]
      });
      return;
    }
  }

  // same episode as last time (or first time) - ask only if it was stopped midway
  var st = getPlayStateSafe(chosen.id);
  if (st.pos > 5000 && !st.done) {
    showResumePopup({
      badge: "WEB SERIES",
      title: cleanTitle(chosen.name),
      sub: info.seriesTitle + " · stopped at " + fmtTime(st.pos),
      pct: st.dur > 0 ? st.pos / st.dur : 0.0,
      options: [
        { primary: true, icon: "play", label: "Resume", sub: "Continue from " + fmtTime(st.pos), onClick: function () { launchSeriesEpisode(eps, idx, info.seriesTitle, info.parentId); } },
        { icon: "restart", label: "Play from start", sub: "Start this episode again", onClick: function () { try { Android.clearPlayState(chosen.id); } catch (e) { } launchSeriesEpisode(eps, idx, info.seriesTitle, info.parentId); } }
      ]
    });
    return;
  }
  launchSeriesEpisode(eps, idx, info.seriesTitle, info.parentId);
}

// ---------- animated popup ----------
var RP_ICONS = {
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
  restart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>',
  list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>'
};

function showResumePopup(cfg) {
  clearTimeout(resumeCloseTimer);
  document.getElementById("rpBadge").textContent = cfg.badge || "";
  document.getElementById("rpTitle").textContent = cfg.title || "";
  document.getElementById("rpSub").textContent = cfg.sub || "";

  var actions = document.getElementById("rpActions");
  actions.innerHTML = "";
  cfg.options.forEach(function (o) {
    var b = document.createElement("div");
    b.className = "rp-btn" + (o.primary ? " primary" : "");
    b.setAttribute("tabindex", "0");
    b.innerHTML = '<div class="ic">' + (RP_ICONS[o.icon] || "") + '</div>'
      + '<div class="tx"><div class="lb"></div><div class="sb"></div></div>';
    b.querySelector(".lb").textContent = o.label;
    b.querySelector(".sb").textContent = o.sub || "";
    b.addEventListener("click", function () {
      closeResumePopup();
      o.onClick();
    });
    actions.appendChild(b);
  });

  // progress ring (animates from empty up to the watched amount)
  if (cfg.pct === null || cfg.pct === undefined) {
    rpRingEl.classList.add("hidden");
  } else {
    rpRingEl.classList.remove("hidden");
    rpRingFg.style.transition = "none";
    rpRingFg.style.strokeDashoffset = "264";
    void rpRingFg.getBoundingClientRect();
    rpRingFg.style.transition = "";
    var pct = Math.max(0.03, Math.min(1, cfg.pct));
    setTimeout(function () { rpRingFg.style.strokeDashoffset = String(264 * (1 - pct)); }, 30);
  }

  // restart the pop animation every time
  var card = document.getElementById("resumeCard");
  card.style.animation = "none";
  void card.offsetWidth;
  card.style.animation = "";
  resumeOverlay.classList.remove("closing");
  resumeOverlay.classList.add("active");
}

function closeResumePopup() {
  if (!resumeOverlay.classList.contains("active")) return;
  resumeOverlay.classList.add("closing");
  clearTimeout(resumeCloseTimer);
  resumeCloseTimer = setTimeout(function () {
    resumeOverlay.classList.remove("active", "closing");
  }, 200);
}

// ---------- Profile > History list ----------
function renderHistory() {
  var list = getHistorySafe();
  document.getElementById("btnClearHistory").style.display = list.length ? "" : "none";

  if (!list.length) {
    historyListEl.innerHTML = '<div class="hist-empty"><div class="e">\uD83D\uDD58</div>'
      + 'Abhi tak kuch nahi dekha.<br>Jo movie / web series aap dekhoge, yaha dikhegi.</div>';
    return;
  }

  var html = "";
  list.forEach(function (e, i) {
    var isSeries = e.type === "series";
    var pct = e.done ? 100 : (e.dur > 0 ? Math.min(100, Math.round(e.pos * 100 / e.dur)) : 0);
    var meta;
    if (isSeries) {
      meta = cleanTitle(e.lastName) + (e.done ? " · Finished" : (e.pos > 5000 ? " · " + fmtTime(e.pos) : ""));
    } else {
      meta = e.done ? "Finished" : (e.pos > 5000 ? "Stopped at " + fmtTime(e.pos) : "Not finished");
    }
    posterUidSeq++;
    html += '<div class="hist-item" data-idx="' + i + '" tabindex="0" style="animation-delay:' + Math.min(i, 8) * 0.05 + 's">'
      + '<div class="hist-thumb"><div class="no-poster" id="poster_u' + posterUidSeq + '" data-poster-query="' + escapeHtml(e.title || cleanTitle(e.lastName)) + '"><div class="gi">\uD83C\uDFAC</div></div>'
      + '<div class="hist-play"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></div></div>'
      + '<div class="hist-info">'
      + '<span class="hist-tag' + (isSeries ? ' series' : '') + '">' + (isSeries ? "WEB SERIES" : "MOVIE") + '</span>'
      + '<div class="hist-title">' + escapeHtml(e.title || cleanTitle(e.lastName)) + '</div>'
      + '<div class="hist-meta">' + escapeHtml(meta) + '</div>'
      + '<div class="hist-bar"><div class="hist-bar-fill" data-w="' + pct + '"></div></div>'
      + '</div>'
      + '<button class="hist-del" data-del="' + i + '" aria-label="Remove"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>'
      + '</div>';
  });
  historyListEl.innerHTML = html;

  historyListEl.querySelectorAll(".hist-item").forEach(function (el) {
    var entry = list[parseInt(el.getAttribute("data-idx"), 10)];
    el.addEventListener("click", function (ev) {
      if (ev.target.closest(".hist-del")) return;
      onHistoryTap(entry);
    });
    el.querySelector(".hist-del").addEventListener("click", function () {
      el.style.transition = "opacity 0.2s, transform 0.2s";
      el.style.opacity = "0";
      el.style.transform = "translateX(30px)";
      setTimeout(function () {
        try { Android.removeHistory(entry.key); } catch (err) { }
        renderHistory();
      }, 200);
    });
  });
  lazyLoadPostersIn(historyListEl);
  // animate the progress bars after first paint
  setTimeout(function () {
    historyListEl.querySelectorAll(".hist-bar-fill").forEach(function (b) { b.style.width = b.getAttribute("data-w") + "%"; });
  }, 60);
}

function confirmClearHistory() {
  confirmTitle.textContent = "Clear history?";
  confirmMsg.textContent = "Your watch history and saved resume points will be removed.";
  confirmDeleteBtn.textContent = "Clear";
  confirmDeleteBtn.onclick = function () {
    try { Android.clearHistory(); } catch (e) { }
    closeConfirm();
    confirmDeleteBtn.textContent = "Delete";
    renderHistory();
  };
  confirmOverlay.classList.add("active");
}

function onHistoryTap(entry) {
  if (entry.type === "series") continueSeriesFromHistory(entry);
  else if (entry.multi) openMultiMoviePicker(entry.lastId, entry.lastName);
  else playMovieWithChoice(entry.lastId, entry.lastName);   // movie: popup (Resume / start over) if stopped midway
}

// Series from History: popup -> Resume (last episode / next one) or pick another episode in the folder
function continueSeriesFromHistory(entry) {
  showOpening(true);
  (entry.multi ? fetchEpisodeFolders : fetchEpisodes)(entry.parentId, function (eps) {
    showOpening(false);
    if (!eps || eps.length === 0) { showToast("Couldn't load episodes - check your internet connection"); return; }
    var idx = indexOfEp(eps, entry.lastId);
    var label, subTxt, startOver = false;
    if (idx < 0) {
      idx = 0; label = "Play from episode 1"; subTxt = cleanTitle(eps[0].name);
    } else if (entry.done) {
      if (idx + 1 < eps.length) { idx = idx + 1; label = "Play next episode"; subTxt = cleanTitle(eps[idx].name); }
      else { label = "Watch last episode again"; subTxt = cleanTitle(eps[idx].name); startOver = true; }
    } else {
      label = "Resume";
      subTxt = cleanTitle(eps[idx].name) + (entry.pos > 5000 ? " · from " + fmtTime(entry.pos) : "");
    }
    var target = idx;
    showResumePopup({
      badge: "WEB SERIES",
      title: entry.title,
      sub: "Last watched: " + cleanTitle(entry.lastName) + (entry.done ? " (finished)" : ""),
      pct: entry.done ? 1 : (entry.dur > 0 ? entry.pos / entry.dur : 0.0),
      options: [
        { primary: true, icon: "play", label: label, sub: subTxt, onClick: function () {
            if (startOver) { try { Android.clearPlayState(entry.lastId); } catch (e) { } }
            launchSeriesEpisode(eps, target, entry.title, entry.parentId);
          } },
        { icon: "list", label: "Choose episode", sub: "Open the " + eps.length + " episodes of this series", onClick: function () { openSeriesFolderFromProfile(entry); } }
      ]
    });
  });
}

function openSeriesFolderFromProfile(entry) {
  folderStack = [{ id: LOCKED_ROOT_FOLDER_ID, name: "My Drive" }];
  enterBrowseFolder(entry.parentId, entry.title);
  browseReturnToProfile = true;   // back button returns to Profile
}


// ==========================================================================
// MULTI-QUALITY (movie folder / episode folder with 1080p, 720p, 480p ... folders)
//
//   Movie folder   -> tap -> quality popup -> plays
//   Series > Season (opens normally) > Episode folder -> tap -> quality popup -> plays
//   Next / auto-next episode keeps the quality that was chosen (player does it natively),
//   and the player has a quality button to change it while watching.
//   Folders / series WITHOUT quality sub-folders work exactly as before.
// ==========================================================================

var QUALITY_RE = /(2160|1440|1080|720|576|540|480|360|240)\s*p|\b4k\b|\buhd\b/i;

function qualityHeightOf(name) {
  var m = QUALITY_RE.exec(name || "");
  if (!m) return 0;
  return m[1] ? parseInt(m[1], 10) : 2160;
}
function qualityLabelOf(h) { return h >= 2160 ? "4K" : h + "p"; }

// Quality variants of a folder, best first: [{id,name,h,label}]
//  (a) quality FOLDERS : Movie/1080p/..., Movie/720p/...   (every sub-folder is just a quality name)
//  (b) quality FILES   : Episode folder holding the SAME episode as several video files
//                        (1080p / 720p / 480p in the file names)
function qualityRemainder(name) {
  return (name || "").replace(QUALITY_RE, "").replace(/[^a-z]/gi, "");
}

function sameItemKey(name) {
  var s = (name || "").toLowerCase().replace(/\.[a-z0-9]{2,4}$/, "").replace(/[^a-z0-9]+/g, " ");
  var qi = s.search(QUALITY_RE);
  var cut = qi >= 0 ? s.substring(0, qi) : s;
  var m = /(s\d{1,2} ?e\d{1,3}|\b(19|20)\d{2}\b)/.exec(cut);
  if (m) cut = cut.substring(0, m.index + m[0].length);
  return cut.replace(/\s+/g, " ").trim();
}

function isSeasonLikeName(n) {
  return /season|^s\d+$|^part \d+$|^vol/i.test(normalizeFolderName(n || ""));
}

function detectQualityFolders(files, ownName) {
  if (!files || !files.length) return null;
  var folders = [], vids = [];
  files.forEach(function (f) {
    if (f.mimeType === "application/vnd.google-apps.folder") folders.push(f);
    else if (isVideoFile(f.name)) vids.push(f);
  });
  var q = [], i, h;

  if (folders.length) {
    // (a) every sub-folder must be a plain quality folder ("1080p", "720p HD", "4K" ...)
    for (i = 0; i < folders.length; i++) {
      h = qualityHeightOf(folders[i].name);
      if (!h || qualityRemainder(folders[i].name).length > 6) return null;
      for (var j = 0; j < q.length; j++) if (q[j].h === h) return null;   // same quality twice = not a quality list
      q.push({ id: folders[i].id, name: folders[i].name, h: h, label: qualityLabelOf(h) });
    }
  } else if (vids.length >= 1 && vids.length <= 6 && !isSeasonLikeName(ownName)) {
    // (b) the same movie / episode as 1-6 video files (quality in the name, or told apart by size)
    var key0 = null;
    for (i = 0; i < vids.length; i++) {
      var k = sameItemKey(vids[i].name);
      if (key0 === null) key0 = k; else if (k !== key0) return null;   // different titles = not one item
    }
    var hs = vids.map(function (v) { return qualityHeightOf(v.name); });
    var real = hs.every(function (x) { return x > 0; });
    if (real) for (i = 0; i < hs.length && real; i++) for (var j2 = i + 1; j2 < hs.length; j2++) if (hs[i] === hs[j2]) real = false;
    if (real) {
      for (i = 0; i < vids.length; i++) q.push({ id: vids[i].id, name: vids[i].name, h: hs[i], label: qualityLabelOf(hs[i]), isFile: true, size: parseInt(vids[i].size, 10) || 0 });
    } else {
      // names don't tell the quality -> biggest file = best; labelled by size (same rule as the native resolver)
      var order = vids.map(function (v, idx) { return { v: v, idx: idx, size: parseInt(v.size, 10) || 0 }; });
      order.sort(function (a, b) { return b.size - a.size || (a.v.name < b.v.name ? -1 : 1); });
      for (i = 0; i < order.length; i++) {
        var o = order[i], hh = hs[o.idx];
        var sz = formatBytes(o.size);
        var lab = (hh > 0 ? qualityLabelOf(hh) + (sz ? " \u00B7 " : "") : "") + (sz || (hh > 0 ? "" : "Original"));
        q.push({ id: o.v.id, name: o.v.name, h: 5000 + (order.length - 1 - i), label: lab, isFile: true, pseudo: true, size: o.size });
      }
    }
  } else {
    return null;
  }
  if (!q.length) return null;
  q.sort(function (a, b) { return b.h - a.h; });
  return q;
}

function getQualityPref(key) {
  try { return Android.getQualityPref(key) || 0; } catch (e) { return 0; }
}

function resolveMultiJs(folderId, preferH, cb) {
  var done = false;
  var failTimer = setTimeout(function () { if (!done) { done = true; cb(null); } }, 20000);
  var cbName = registerTempCallback(function (res) {
    if (done) return;
    done = true;
    clearTimeout(failTimer);
    if (!res || res.error || !res.fileId) { cb(null); return; }
    cb(res);
  });
  try { Android.resolveMulti(folderId, preferH || 0, cbName); }
  catch (e) { done = true; clearTimeout(failTimer); cb(null); }
}

// Clicking any folder: if it holds quality folders -> picker, else open normally (list is reused, no 2nd fetch)
function openFolderSmart(id, name, fromSearch) {
  if (guardLock(id)) return;
  // where the user is browsing right now (no network needed): [My Drive, Web Series, Show] -> parent = Show
  var stackCtx = null;
  try {
    var top = folderStack[folderStack.length - 1];
    if (!fromSearch && viewMode === "browse" && top && top.id === currentFolderId && !searchOverlay.classList.contains("active")) {
      stackCtx = folderStack.slice();
    }
  } catch (e) { stackCtx = null; }
  showOpening(true);
  var done = false;
  var failTimer = setTimeout(function () { if (!done) { done = true; showOpening(false); enterBrowseFolder(id, name); } }, 12000);
  var cbName = registerTempCallback(function (data) {
    if (done) return;
    done = true;
    clearTimeout(failTimer);
    showOpening(false);
    if (data && data.error === "locked") { lockedToast(); return; }
    if (!data || data.error) { enterBrowseFolder(id, name); return; }
    var q = detectQualityFolders(data.files, name);
    if (!q) { enterBrowseFolder(id, name, data); return; }
    onQualityFolderOpened(id, name, q, stackCtx);
  });
  try { Android.listFiles(id, cbName); }
  catch (e) { done = true; clearTimeout(failTimer); showOpening(false); enterBrowseFolder(id, name); }
}

// Is this multi-quality folder an EPISODE (Series > Season > Episode) or a MOVIE?
function onQualityFolderOpened(id, name, q, stackCtx) {
  if (stackCtx && stackCtx.length) {
    // chain[0] = this folder, chain[1] = parent (the folder being browsed), chain[2..] = ancestors
    var ch = [{ id: id, name: name }];
    for (var k = stackCtx.length - 1; k >= 0; k--) ch.push({ id: stackCtx[k].id, name: stackCtx[k].name });
    decideMultiKind(id, name, q, ch);
    return;
  }
  showOpening(true);
  var done = false;
  var failTimer = setTimeout(function () { if (!done) { done = true; showOpening(false); decideMultiKind(id, name, q, []); } }, 8000);
  var cbName = registerTempCallback(function (res) {
    if (done) return;
    done = true;
    clearTimeout(failTimer);
    showOpening(false);
    decideMultiKind(id, name, q, (res && res.chain) ? res.chain : []);
  });
  try { Android.getFolderChain(id, cbName); }
  catch (e) { done = true; clearTimeout(failTimer); showOpening(false); decideMultiKind(id, name, q, []); }
}

// MOVIE or EPISODE?  chain[0] = this folder, chain[1] = parent, chain[2..] = ancestors
function decideMultiKind(id, name, q, chain) {
  var parent = chain[1];
  var isSeries = false;
  if (parent && looksLikeEpisode(name)) isSeries = true;   // "...S01E01..." in the folder name = an episode
  if (parent && !isSeries) {
    var pn = normalizeFolderName(parent.name);
    if (/season|^s\d+$/.test(pn)) isSeries = true;
    else {
      for (var i = 1; i < chain.length; i++) {
        var cn = normalizeFolderName(chain[i].name);
        // the parent itself may be the show folder inside "Web Series" etc. -> look from the parent upwards
        if (i >= 2 && /series|anime|cartoon|animation|drama|tv ?show/.test(cn) && !/movie|film/.test(cn)) { isSeries = true; break; }
      }
    }
  }
  if (!isSeries) { openMultiMoviePicker(id, name, q); return; }
  var title = parent.name;
  if (/season|^s\d+$/i.test((parent.name || "").trim()) && chain[2]) title = chain[2].name + " - " + parent.name;
  // where a downloaded episode goes: Show > Season (or straight into Show when there is no season folder)
  var dl;
  if (isSeasonLikeName(parent.name) && chain[2]) dl = { top: chain[2].name, prefix: [parent.name] };
  else dl = { top: parent.name, prefix: [] };
  openEpisodePicker(id, name, q, parent.id, title, dl);
}

// ---------- quality popup (reuses the animated resume popup) ----------
// Settings > default quality: highest available quality <= the chosen one (else the smallest). null = can't decide.
function pickQualityFor(qs, want) {
  var known = (qs || []).filter(function (x) { return x.h < 5000; });
  if (!known.length) return null;
  var best = null;
  known.forEach(function (x) { if (x.h <= want && (best === null || x.h > best)) best = x.h; });
  if (best === null) { best = known[0].h; known.forEach(function (x) { if (x.h < best) best = x.h; }); }
  return best;
}

function showQualityPicker(cfg) {
  // cfg: {badge,title,sub,stateId,qualities,prefH,onPick(h),mode:"watch"|"download",back}
  var isDl = cfg.mode === "download";
  if (userMaxQuality > 0 && cfg.qualities && cfg.qualities.length) {   // admin limit (e.g. max 480p)
    var allowed = cfg.qualities.filter(function (x) { return x.h < 5000 && x.h <= userMaxQuality; });
    if (!allowed.length) allowed = [cfg.qualities[cfg.qualities.length - 1]];   // keep the smallest one
    cfg = Object.assign({}, cfg, { qualities: allowed });
  }
  var st = isDl ? { pos: 0, dur: 0, done: false } : getPlayStateSafe(cfg.stateId);
  var resumable = !isDl && st.pos > 5000 && !st.done;
  var best = cfg.qualities[0].h;
  var def = cfg.prefH || 0;
  var hasDef = cfg.qualities.some(function (x) { return x.h === def; });
  if (!hasDef) def = best;

  // Settings: default quality / resume popup OFF -> start without showing this popup
  try {
    var skQ = getInt_(isDl ? "dl_q" : "p_wq", 0);
    var resumeAsk = getBool_("p_resume", true);
    var usePref = !!(cfg.prefH && hasDef);
    var autoH = null;
    if (isDl) {
      if (skQ > 0) autoH = pickQualityFor(cfg.qualities, skQ);
    } else if (resumable) {
      if (!resumeAsk) autoH = usePref ? def : (skQ > 0 ? pickQualityFor(cfg.qualities, skQ) : null);
      if (!resumeAsk && autoH === null) autoH = def;
    } else if (skQ > 0) {
      autoH = usePref ? def : pickQualityFor(cfg.qualities, skQ);
    }
    if (autoH !== null && autoH !== undefined) {
      logEv(isDl ? "dl_quality" : "quality", (cfg.title || "") + " | auto " + autoH);
      cfg.onPick(autoH);
      return;
    }
  } catch (e) { }

  var options = cfg.qualities.map(function (x) {
    var tag = (x.h === def && cfg.prefH ? "Last used" : (x.h >= 5000 ? (x.h === best ? "Best quality" : "Smaller file") : x.h >= 2160 ? "Ultra HD" : x.h >= 1080 ? "Full HD" : x.h >= 720 ? "HD" : "Data saver"));
    return {
      primary: x.h === def, icon: isDl ? "download" : "play", label: x.label,
      sub: (isDl ? "Download \u00B7 " : "") + tag + (resumable ? " \u00B7 resumes from " + fmtTime(st.pos) : ""),
      onClick: function () { logEv(isDl ? "dl_quality" : "quality", (cfg.title || "") + " | " + x.label); cfg.onPick(x.h); }
    };
  });
  if (resumable) {
    options.push({ icon: "restart", label: "Start from beginning", sub: "Choose quality, play from 0:00", onClick: function () {
      try { Android.clearPlayState(cfg.stateId); } catch (e) { }
      showQualityPicker(cfg);
    } });
  }
  if (cfg.back) {
    options.push({ icon: "restart", label: "Back", sub: "Watch / Download", onClick: cfg.back });
  }
  showResumePopup({
    badge: cfg.badge, title: cfg.title,
    sub: cfg.sub + (resumable ? " \u00B7 stopped at " + fmtTime(st.pos) : ""),
    pct: resumable && st.dur > 0 ? st.pos / st.dur : null,
    options: options
  });
}

// Step 1 on every movie / episode tap: "Watch or Download?"  ->  step 2: quality list
//   cfg: {badge,title,stateId,qualities,browse,watchCfg,downloadId,onWatchPick(h)}
function showWatchDownloadChoice(cfg) {
  var st = getPlayStateSafe(cfg.stateId);
  var resumable = st.pos > 5000 && !st.done;
  function backToChoice() { showWatchDownloadChoice(cfg); }
  function startWatch() {
    showQualityPicker({ badge: cfg.badge, title: cfg.title, sub: cfg.sub || "Choose quality", stateId: cfg.stateId,
      qualities: cfg.qualities, prefH: cfg.prefH, mode: "watch", back: backToChoice, onPick: cfg.onWatchPick });
  }
  function startDownload() {
    showQualityPicker({ badge: cfg.badge, title: cfg.title, sub: "Choose quality to download", stateId: cfg.stateId,
      qualities: cfg.qualities, prefH: 0, mode: "download", back: backToChoice,
      onPick: function (h) {
        showOpening(true);
        resolveMultiJs(cfg.downloadId, h, function (res) {
          showOpening(false);
          if (!res) { showToast("Couldn't start download - check your internet connection"); return; }
          askDlLocation(function () {
            startFileDownload(res.fileId, res.fileName || cfg.title,
              { displayName: cfg.dlDisplayName || cfg.title, posterName: cfg.dlPosterName || cfg.dlDisplayName || cfg.title,
                folderName: cfg.dlFolder, subPath: cfg.dlSubPath });
          });
        });
      } });
  }
  // (the "Browse files" option was removed on purpose - users can no longer open the raw movie / episode folder)
  showResumePopup({
    badge: cfg.badge, title: cfg.title, sub: "What do you want to do?",
    pct: resumable && st.dur > 0 ? st.pos / st.dur : null,
    options: [
      { primary: true, icon: "play", label: "Watch", sub: "Stream now" + (resumable ? " \u00B7 resume from " + fmtTime(st.pos) : "") + " \u00B7 choose quality", onClick: startWatch },
      { icon: "download", label: "Download", sub: "Save offline \u00B7 choose quality", onClick: startDownload }
    ]
  });
}

function openMultiMoviePicker(id, name, q) {
  if (q) { showMovieQuality(id, name, q); return; }
  // from History: need the quality list first
  showOpening(true);
  var cbName = registerTempCallback(function (data) {
    showOpening(false);
    var qq = (data && !data.error) ? detectQualityFolders(data.files, name) : null;
    if (!qq) { showToast("Couldn't load qualities - check your internet connection"); return; }
    showMovieQuality(id, name, qq);
  });
  try { Android.listFiles(id, cbName); } catch (e) { showOpening(false); }
}

function showMovieQuality(id, name, q) {
  showWatchDownloadChoice({
    badge: "MOVIE", title: cleanTitle(name), sub: "Choose quality", stateId: id, qualities: q, downloadId: id,
    dlDisplayName: name, dlPosterName: name,
    prefH: getQualityPref(id),
    onWatchPick: function (h) {
      try { Android.setQualityPref(id, h); } catch (e) { }
      showOpening(true);
      resolveMultiJs(id, h, function (res) {
        showOpening(false);
        if (!res) { showToast("Couldn't load this movie - check your internet connection"); return; }
        var meta = { htype: "movie", hkey: id, htitle: cleanTitle(name), hparent: "",
                     mq: { sid: id, h: res.height, variants: res.variants, fname: res.fileName } };
        Android.openFileEx(res.fileId, name, JSON.stringify(meta));
      });
    }
  });
}

function openEpisodePicker(epId, epName, q, seasonId, seriesTitle, dl) {
  showWatchDownloadChoice({
    badge: "WEB SERIES", title: epName, sub: seriesTitle, stateId: epId, qualities: q, downloadId: epId,
    dlDisplayName: epName, dlPosterName: (dl && dl.top) || seriesTitle,
    dlFolder: dl ? dl.top : undefined, dlSubPath: dl ? dl.prefix : undefined,
    prefH: getQualityPref(seasonId),
    onWatchPick: function (h) {
      try { Android.setQualityPref(seasonId, h); } catch (e) { }
      showOpening(true);
      fetchEpisodeFolders(seasonId, function (eps) {
        showOpening(false);
        var idx = eps ? indexOfEp(eps, epId) : -1;
        if (!eps || idx < 0) { eps = [{ id: epId, name: epName, multi: true }]; idx = 0; showToast("Episode list not found - next episode won't be available"); }
        launchSeriesEpisode(eps, idx, seriesTitle, seasonId, h);
      });
    }
  });
}


// ==========================================================================
// DOWNLOAD ALL with quality choice
//   Scans the folder tree. Movie / episode folders that hold several qualities are "units".
//   1) pick ONE quality for everything,
//   2) a season that doesn't have it (or only some of its episodes do) tells you so and lets
//      you pick another quality for that season (or skip it),
//   3) only the chosen quality of each episode is downloaded - not every quality.
//   Folders without any quality structure download exactly like before.
// ==========================================================================

function dlListFolder(id, cb) {
  var done = false;
  var t = setTimeout(function () { if (!done) { done = true; cb(null); } }, 20000);
  var n = registerTempCallback(function (d) {
    if (done) return;
    done = true; clearTimeout(t);
    cb(d && !d.error && d.files ? d : null);
  });
  try { Android.listFiles(id, n); } catch (e) { done = true; clearTimeout(t); cb(null); }
}

function scanFolderForDownload(rootId, rootName, cb) {
  var units = [], plain = [], queue = [], active = 0, finished = false, failed = false, scanned = 0;

  function finish() {
    if (finished) return;
    if (active === 0 && queue.length === 0) { finished = true; cb({ units: units, plain: plain, failed: failed }); }
  }
  function pump() {
    while (active < 5 && queue.length) { var task = queue.shift(); active++; task(); }
    finish();
  }
  function enqueue(task) { queue.push(task); pump(); }
  function taskDone() { active--; pump(); }

  function walk(id, name, path, depth) {
    enqueue(function () {
      dlListFolder(id, function (data) {
        scanned++;
        if (scanned % 5 === 0) showOpening(true);
        if (!data) { failed = true; taskDone(); return; }
        var q = depth <= 8 ? detectQualityFolders(data.files, name) : null;
        if (q) {
          var unit = { id: id, name: name, subPath: path.length ? path.slice(0, path.length - 1) : [], variants: [] };
          units.push(unit);
          q.forEach(function (v) {
            if (v.isFile) {
              unit.variants.push({ h: v.h, label: v.label, file: { id: v.id, name: v.name, size: v.size || 0 } });
            } else {
              enqueue(function () {   // quality FOLDER -> find its video file
                dlListFolder(v.id, function (d2) {
                  if (d2) {
                    for (var i = 0; i < d2.files.length; i++) {
                      var f = d2.files[i];
                      if (f.mimeType !== "application/vnd.google-apps.folder" && isVideoFile(f.name)) {
                        unit.variants.push({ h: v.h, label: v.label, file: { id: f.id, name: f.name, size: parseInt(f.size, 10) || 0 } });
                        break;
                      }
                    }
                  } else { failed = true; }
                  taskDone();
                });
              });
            }
          });
        } else {
          data.files.forEach(function (f) {
            if (f.mimeType === "application/vnd.google-apps.folder") walk(f.id, f.name, path.concat(f.name), depth + 1);
            else plain.push({ id: f.id, name: f.name, size: parseInt(f.size, 10) || 0, subPath: path });
          });
        }
        taskDone();
      });
    });
  }
  walk(rootId, rootName, [], 0);
}

function smartFolderDownload(folderId, folderName, ctx) {
  ctx = ctx || { top: folderName, prefix: [] };
  showToast("Scanning folder: " + folderName);
  showOpening(true);
  scanFolderForDownload(folderId, folderName, function (res) {
    showOpening(false);
    var units = res.units.filter(function (u) { return u.variants.length > 0; });
    if (!units.length) { plainFolderDownload(folderId, folderName, ctx); return; }   // no quality structure: old behaviour

    // group the units by season (= the folder that holds the episode folders)
    var groups = {}, order = [];
    units.forEach(function (u) {
      var key = u.subPath.join("/");
      if (!groups[key]) {
        groups[key] = { key: key, label: u.subPath.length ? u.subPath[u.subPath.length - 1] : folderName, units: [] };
        order.push(key);
      }
      groups[key].units.push(u);
      u.byH = {};
      u.variants.forEach(function (v) { if (!u.byH[v.h]) u.byH[v.h] = v; });
    });
    var glist = order.map(function (k) { return groups[k]; });

    // coverage per quality over ALL units
    var cover = {}, labels = {};
    units.forEach(function (u) {
      Object.keys(u.byH).forEach(function (h) {
        var c = cover[h] || (cover[h] = { n: 0, bytes: 0 });
        c.n++; c.bytes += u.byH[h].file.size || 0;
        labels[h] = u.byH[h].label;
      });
    });
    var heights = Object.keys(cover).map(Number).sort(function (a, b) { return b - a; });
    var noun = glist.length > 1 || units.length > 1 ? "episodes" : "file";
    var pref = getQualityPref("download");
    var def = heights.indexOf(pref) >= 0 ? pref : heights[0];

    // Settings > Default download quality: skip the popup and download at that quality
    var skDl = getInt_("dl_q", 0);
    if (skDl > 0) {
      var phDl = pickQualityFor(heights.map(function (h) { return { h: h }; }), skDl);
      if (phDl !== null && cover[phDl]) {
        dlResolveGroups(folderName, glist, phDl, labels, units, res.plain, ctx);
        return;
      }
    }

    showResumePopup({
      badge: "DOWNLOAD", title: cleanTitle(folderName),
      sub: "Choose quality \u00B7 " + units.length + " " + (units.length > 1 ? "items" : "item") + (glist.length > 1 ? " in " + glist.length + " groups" : ""),
      pct: null,
      options: heights.map(function (h) {
        var c = cover[h];
        var info = (units.length > 1 ? c.n + "/" + units.length + " " + noun : "") + (c.bytes ? (units.length > 1 ? " \u00B7 " : "") + "\u2248 " + formatBytes(c.bytes) : "");
        if (units.length > 1 && c.n < units.length) info += " \u00B7 missing in some";
        return { primary: h === def, icon: "play", label: labels[h], sub: info, onClick: function () { dlResolveGroups(folderName, glist, h, labels, units, res.plain, ctx); } };
      })
    });
  });
}

// For every group (season): is the wanted quality there for ALL its episodes? If not -> ask what to do.
function dlResolveGroups(folderName, glist, wantH, labels, units, plain, ctx) {
  try { Android.setQualityPref("download", wantH); } catch (e) { }
  var choices = {};   // group key -> chosen height (null = skip)

  function next(i) {
    if (i >= glist.length) { dlStartDownload(folderName, glist, choices, plain, ctx); return; }
    var g = glist[i];
    var have = 0;
    g.units.forEach(function (u) { if (u.byH[wantH]) have++; });
    if (have === g.units.length) { choices[g.key] = wantH; next(i + 1); return; }

    // this season lacks the wanted quality (fully or partly) -> offer the qualities it does have
    var cov = {};
    g.units.forEach(function (u) { Object.keys(u.byH).forEach(function (h) { cov[h] = (cov[h] || 0) + 1; }); });
    var alts = Object.keys(cov).map(Number).sort(function (a, b) {
      var fa = cov[a] === g.units.length ? 0 : 1, fb = cov[b] === g.units.length ? 0 : 1;
      if (fa !== fb) return fa - fb;                       // qualities that cover the whole season first
      var da = (a <= wantH ? 0 : 100000) + Math.abs(a - wantH), db = (b <= wantH ? 0 : 100000) + Math.abs(b - wantH);
      return da - db;                                      // then the closest to the wanted one
    });
    var wantLabel = labels[wantH] || qualityLabelOf(wantH);
    var opts = alts.map(function (h, idx) {
      return { primary: idx === 0, icon: "play", label: labels[h] || qualityLabelOf(h),
               sub: cov[h] + "/" + g.units.length + " " + (g.units.length > 1 ? "episodes" : "file") + (cov[h] < g.units.length ? " \u00B7 rest get the closest quality" : ""),
               onClick: function () { choices[g.key] = h; next(i + 1); } };
    });
    opts.push({ icon: "restart", label: "Skip " + g.label, sub: "Don't download this one", onClick: function () { choices[g.key] = null; next(i + 1); } });
    showResumePopup({
      badge: "QUALITY NOT AVAILABLE", title: g.label,
      sub: have === 0 ? wantLabel + " is not available here. Choose another quality for " + g.label
                      : wantLabel + " is missing in " + (g.units.length - have) + " of " + g.units.length + " episodes. Choose a quality for " + g.label,
      pct: null, options: opts
    });
  }
  next(0);
}

function dlStartDownload(folderName, glist, choices, plain, ctx) {
  askDlLocation(function () { dlStartDownload_(folderName, glist, choices, plain, ctx); });
}

function dlStartDownload_(folderName, glist, choices, plain, ctx) {
  ctx = ctx || { top: folderName, prefix: [] };
  var files = [], skipped = 0, bytes = 0;
  glist.forEach(function (g) {
    var h = choices[g.key];
    if (h === null || h === undefined) { skipped += g.units.length; return; }
    g.units.forEach(function (u) {
      var v = u.byH[h];
      if (!v) {   // this episode lacks it: closest quality (lower first)
        var best = null, bestScore = 1e9;
        u.variants.forEach(function (x) {
          var sc = (x.h <= h ? 0 : 100000) + Math.abs(x.h - h);
          if (sc < bestScore) { bestScore = sc; best = x; }
        });
        v = best;
      }
      if (v) { files.push({ id: v.file.id, name: v.file.name, subPath: ctx.prefix.concat(u.subPath) }); bytes += v.file.size || 0; }
    });
  });
  (plain || []).forEach(function (f) { files.push({ id: f.id, name: f.name, subPath: ctx.prefix.concat(f.subPath || []) }); });
  if (!files.length) { showToast("Nothing selected to download"); return; }
  try { Android.downloadSelection(ctx.top, JSON.stringify(files)); }
  catch (e) { showToast("Content download is not supported on this device"); return; }
  prefetchDownloadPoster(ctx.top, { type: "folder", name: ctx.top });
  showToast("Downloading " + files.length + " file" + (files.length > 1 ? "s" : "") + (bytes ? " \u00B7 \u2248 " + formatBytes(bytes) : "") + (skipped ? " (" + skipped + " skipped)" : ""));
  goDownloads();
}


// ==========================================================================
// ADMIN PANEL REPORTING
// Tells the native side which screen / folder / search the user is on, so the
// admin panel can show it live (see PresenceManager.reportScreen). Polls a
// tiny state string, so no navigation function needs to be touched; it only
// calls Android when something actually changed.
// ==========================================================================
var _adminLastRep = "";

function adminScreenState() {
  var screen = "", folder = "", search = "";
  try {
    var searching = searchOverlay && searchOverlay.classList.contains("active");
    var names = [];
    var i;
    if (viewMode === "browse") {
      screen = "Browsing folders";
      for (i = 0; i < folderStack.length; i++) names.push(folderStack[i].name);
      folder = names.join(" \u203A ");
    } else if (viewMode === "downloadFolder") {
      screen = "Downloads folder";
      names.push("Downloads");
      if (currentDownloadFolderName) names.push(currentDownloadFolderName);
      for (i = 0; i < currentDownloadSubPath.length; i++) names.push(currentDownloadSubPath[i]);
      folder = names.join(" \u203A ");
    } else if (viewMode === "home") { screen = "Home"; folder = "Home"; }
    else if (viewMode === "movies") { screen = "Movies tab"; folder = "Movies"; }
    else if (viewMode === "webseries") { screen = "Web Series tab"; folder = "Web Series"; }
    else if (viewMode === "downloads") { screen = "Downloads"; folder = "Downloads"; }
    else if (viewMode === "profile") { screen = "Profile"; }
    else if (viewMode === "history") { screen = "History"; }
    else if (viewMode === "about") { screen = "About"; }
    else if (viewMode === "request") { screen = "Request a movie"; }
    else if (viewMode === "settings") { screen = "Settings"; }
    else { screen = String(viewMode || ""); }
    if (searching) {
      screen = "Search";
      search = String(searchInput.value || "").trim();
    }
  } catch (e) { }
  return { screen: screen, folder: folder, search: search };
}

setInterval(function () {
  try {
    var st = adminScreenState();
    var key = st.screen + "|" + st.folder + "|" + st.search;
    if (key === _adminLastRep) return;
    _adminLastRep = key;
    Android.reportScreen(st.screen, st.folder, st.search);
  } catch (e) { }   // older APK without reportScreen -> ignore
}, 1500);


// ===========================================================================
//  SHARE DOWNLOADS OVER WI-FI / HOTSPOT
//  Phone A: "Share my downloads" -> serves its finished downloads on the local network (ShareServer.java).
//  Phone / TV B: "Connect to a device" -> finds A, asks the 4-digit code, then the Downloads tab shows A's
//  downloads (same folder / season / banner layout) and plays them streamed from A. No internet needed.
// ===========================================================================
var SHARE_ON_KEY = "dflix_share_on";
var SHARE_LAST_KEY = "dflix_share_last";
var sharePushTimer = null;
var shareScanToken = 0;

function loadDownloadFolderPostersLocal() {
  try {
    var raw = localStorage.getItem(DOWNLOAD_FOLDER_POSTERS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (e) { return {}; }
}

function shareIsHosting() {
  try { return localStorage.getItem(SHARE_ON_KEY) === "1"; } catch (e) { return false; }
}

function buildShareData() {
  var items = loadDownloadsLocal().filter(function (i) { return i.status === "completed"; }).map(function (i) {
    return {
      id: i.id, name: i.name, status: "completed", isFolder: false,
      folderName: i.folderName || "", subPath: i.subPath || [],
      displayName: i.displayName || "", posterName: i.posterName || "",
      posterKey: i.posterKey || "",
      poster: i.poster || "",
      ts: i.ts || 0
    };
  });
  var fp = {};
  var local = loadDownloadFolderPostersLocal();
  Object.keys(local).forEach(function (k) {
    if (local[k]) fp[k] = local[k];
  });
  return { items: items, folderPosters: fp };
}

function pushShareData() {
  if (!shareIsHosting()) return;
  try { Android.shareSetData(JSON.stringify(buildShareData())); } catch (e) { /* older APK */ }
}

function schedulePushShareData() {
  if (!shareIsHosting()) return;
  clearTimeout(sharePushTimer);
  sharePushTimer = setTimeout(pushShareData, 1200);
}

function shareBox() { return document.getElementById("shareBox"); }

// html + {act: handler}; every element with data-act gets its handler
function shSet(html, handlers) {
  var box = shareBox();
  box.innerHTML = html;
  box.querySelectorAll("[data-act]").forEach(function (el) {
    var h = handlers && handlers[el.getAttribute("data-act")];
    if (h) el.addEventListener("click", function () { h(el); });
  });
}

function shBtn(act, label, cls) {
  return '<button class="confirm-btn ' + (cls || "") + '" data-act="' + act + '">' + label + '</button>';
}

var transferMode = false;   // true = Transfer panel (copy files), false = Share panel (watch)
var copyPeer = null;        // the device we are receiving files from

function openTransferPanel() {
  transferMode = true;
  shareShowHome();
  document.getElementById("shareOverlay").classList.add("active");
}

function openSharePanel() {
  transferMode = false;
  shareShowHome();
  document.getElementById("shareOverlay").classList.add("active");
}

function closeSharePanel() {
  shareScanToken++;   // ignore any scan still running
  document.getElementById("shareOverlay").classList.remove("active");
}

function shareShowHome() {
  shareScanToken++;
  if (transferMode) {
    shSet('<div class="confirm-title">Transfer files</div>'
      + '<div class="confirm-msg">Copy videos to another phone. Both must be on the same Wi-Fi or phone hotspot.</div>'
      + '<div class="sh-col">'
      + shBtn("send", "\uD83D\uDCE4 Send files" + (shareIsHosting() ? " (ON)" : ""), "primary")
      + shBtn("recv", "\uD83D\uDCE5 Receive files")
      + shBtn("prog", "Show transfer progress")
      + shBtn("close", "Close") + '</div>', {
      send: shareShowHost,
      recv: shareShowScan,
      prog: function () { xferHidden = {}; closeSharePanel(); xferTick(); },
      close: closeSharePanel
    });
    return;
  }
  var html = '<div class="confirm-title">Share (watch from another phone)</div>'
    + '<div class="confirm-msg">Both devices must be on the same Wi-Fi or phone hotspot. Internet is not needed.</div>'
    + '<div class="sh-col">'
    + shBtn("host", "\uD83D\uDCE4 Share my downloads" + (shareIsHosting() ? " (ON)" : ""), "primary")
    + shBtn("scan", "\uD83D\uDCFA Connect to a device");
  if (shareRemote) html += shBtn("disc", "Disconnect from " + escapeHtml(shareRemote.name));
  html += shBtn("close", "Close") + '</div>';
  shSet(html, { host: shareShowHost, scan: shareShowScan, disc: function () { shareDisconnect(); closeSharePanel(); }, close: closeSharePanel });
}

function shareShowHost() {
  shSet('<div class="confirm-title">Share my downloads</div><div class="confirm-msg">Starting...</div>', {});
  var cb = registerTempCallback(function (res) {
    if (!res || !res.ok) {
      shSet('<div class="confirm-title">Share my downloads</div><div class="confirm-msg">Could not start sharing. Check that Wi-Fi / hotspot is on and try again.</div>'
        + '<div class="sh-col">' + shBtn("back", "Back") + '</div>', { back: shareShowHome });
      return;
    }
    try { localStorage.setItem(SHARE_ON_KEY, "1"); } catch (e) { }
    pushShareData();
    var ips = (res.ips && res.ips.length) ? res.ips.join("  |  ") : "no network found - turn on hotspot / Wi-Fi";
    var count = loadDownloadsLocal().filter(function (i) { return i.status === "completed"; }).length;
    shSet('<div class="confirm-title">Sharing is ON</div>'
      + '<div class="share-code">' + escapeHtml(res.code) + '</div>'
      + '<div class="share-sub">' + escapeHtml(res.name) + '<br>' + escapeHtml(ips) + '<br>' + count + ' finished download(s) shared<br><br>'
      + 'On the other device: Downloads &rarr; ' + (transferMode ? 'Transfer &rarr; Receive files' : 'Share &rarr; Connect to a device') + ', then enter this code.</div>'
      + '<div class="sh-col">' + shBtn("stop", "Stop sharing") + shBtn("back", "Back") + '</div>', {
      stop: function () {
        try { Android.shareStop(); } catch (e) { }
        try { localStorage.setItem(SHARE_ON_KEY, "0"); } catch (e) { }
        showToast("Sharing stopped");
        shareShowHome();
      },
      back: shareShowHome
    });
  });
  try { Android.shareStart(cb); }
  catch (e) {
    delete window[cb];
    shSet('<div class="confirm-title">Share my downloads</div><div class="confirm-msg">Please update the app to use this feature.</div>'
      + '<div class="sh-col">' + shBtn("back", "Back") + '</div>', { back: shareShowHome });
  }
}

function shareShowScan() {
  var token = ++shareScanToken;
  shSet('<div class="confirm-title">Connect to a device</div><div class="confirm-msg">Searching for devices that are sharing...</div>'
    + '<div class="sh-col">' + shBtn("back", "Cancel") + '</div>', { back: shareShowHome });
  var cb = registerTempCallback(function (list) {
    if (token !== shareScanToken) return;   // panel closed / screen changed meanwhile
    list = list || [];
    var html = '<div class="confirm-title">Connect to a device</div>';
    html += list.length
      ? '<div class="confirm-msg">Select the device:</div>'
      : '<div class="confirm-msg">No device found. On the other device open ' + (transferMode ? 'Transfer &rarr; Send files' : 'Share &rarr; Share my downloads') + ', and make sure the hotspot / Wi-Fi is on.</div>';
    html += '<div class="sh-col">';
    list.forEach(function (d, i) {
      html += '<button class="confirm-btn share-dev" data-act="dev' + i + '">' + escapeHtml(d.name) + '<small>' + escapeHtml(d.ip) + '</small></button>';
    });
    html += shBtn("again", "Search again") + shBtn("manual", "Enter IP manually") + shBtn("back", "Back") + '</div>';
    var handlers = { again: shareShowScan, manual: shareShowManualIp, back: shareShowHome };
    list.forEach(function (d, i) { handlers["dev" + i] = function () { shareChooseDevice(d.ip, d.name); }; });
    shSet(html, handlers);
  });
  try { Android.shareScan(cb); }
  catch (e) {
    delete window[cb];
    shSet('<div class="confirm-title">Connect to a device</div><div class="confirm-msg">Please update the app to use this feature.</div>'
      + '<div class="sh-col">' + shBtn("back", "Back") + '</div>', { back: shareShowHome });
  }
}

function shareShowManualIp() {
  shareShowKeypad({
    title: "Device IP", sub: "Shown on the sharing device (e.g. 192.168.43.1)", dots: true, max: 15,
    onDone: function (ip) { shareChooseDevice(ip, ip); },
    onBack: shareShowScan
  });
}

function shareChooseDevice(ip, name) {
  // same device as last time? try its remembered code first
  var last = null;
  try { last = JSON.parse(localStorage.getItem(SHARE_LAST_KEY) || "null"); } catch (e) { }
  if (last && last.ip === ip && last.code) {
    shareConnect(ip, name, last.code, function () { shareAskCode(ip, name); });
  } else {
    shareAskCode(ip, name);
  }
}

function shareAskCode(ip, name) {
  shareShowKeypad({
    title: "Enter code", sub: "4-digit code shown on " + name, dots: false, max: 4,
    onDone: function (code) { shareConnect(ip, name, code, function (status) {
      showToast(status === 401 ? "Wrong code" : "Couldn't reach the device");
      shareAskCode(ip, name);
    }); },
    onBack: shareShowScan
  });
}

// Number pad (works with a TV remote and with touch)
function shareShowKeypad(cfg) {
  var buf = "";
  function draw() {
    var keys = "";
    ["1", "2", "3", "4", "5", "6", "7", "8", "9"].forEach(function (k) { keys += shBtn("k" + k, k); });
    keys += cfg.dots ? shBtn("k.", ".") : '<span></span>';
    keys += shBtn("k0", "0") + shBtn("del", "\u232B");
    var html = '<div class="confirm-title">' + escapeHtml(cfg.title) + '</div>'
      + '<div class="share-sub">' + escapeHtml(cfg.sub || "") + '</div>'
      + '<div class="share-pin">' + (buf ? escapeHtml(buf) : "&nbsp;") + '</div>'
      + '<div class="share-keys">' + keys + '</div>'
      + '<div class="sh-col" style="margin-top:12px">' + (cfg.dots ? shBtn("ok", "Connect", "primary") : "") + shBtn("back", "Back") + '</div>';
    var h = {
      del: function () { buf = buf.slice(0, -1); draw(); },
      back: cfg.onBack || shareShowHome,
      ok: function () { if (buf.length >= 7) cfg.onDone(buf); else showToast("Enter the full IP"); }
    };
    "0123456789.".split("").forEach(function (c) {
      h["k" + c] = function () {
        if (buf.length >= cfg.max) return;
        buf += c;
        if (!cfg.dots && buf.length === cfg.max) { draw(); cfg.onDone(buf); return; }
        draw();
      };
    });
    shSet(html, h);
  }
  draw();
}

function shareConnect(ip, name, code, onFail) {
  shSet('<div class="confirm-title">Connecting...</div><div class="confirm-msg">' + escapeHtml(name) + '</div>', {});
  var cb = registerTempCallback(function (res) {
    if (!res || !res.ok) { onFail(res ? res.status : 0); return; }
    var d = res.data || {};
    if (transferMode) {
      copyPeer = { ip: ip, code: code, name: name, items: d.items || [], folderPosters: d.folderPosters || {} };
      try { localStorage.setItem(SHARE_LAST_KEY, JSON.stringify({ ip: ip, code: code, name: name })); } catch (e) { }
      openCopyPicker();
      return;
    }
    shareRemote = { ip: ip, code: code, name: name, items: d.items || [], folderPosters: d.folderPosters || {} };
    try { localStorage.setItem(SHARE_LAST_KEY, JSON.stringify({ ip: ip, code: code, name: name })); } catch (e) { }
    document.body.classList.add("share-remote");
    closeSharePanel();
    goDownloads();
    updateShareBar();
    showToast("Connected to " + name);
  });
  try { Android.shareFetch(ip, code, cb); }
  catch (e) { delete window[cb]; onFail(0); }
}

function shareRefresh() {
  if (!shareRemote) return;
  var r = shareRemote;
  var cb = registerTempCallback(function (res) {
    if (!shareRemote || shareRemote !== r) return;
    if (!res || !res.ok) { showToast("Couldn't reach " + r.name); return; }
    r.items = (res.data && res.data.items) || [];
    r.folderPosters = (res.data && res.data.folderPosters) || {};
    if (viewMode === "downloadFolder" && !loadDownloads().some(function (i) { return i.folderName === currentDownloadFolderName; })) goDownloads();
    else if (viewMode === "downloadFolder") refreshDownloadFolderViewIfOpen();
    else renderDownloadsList();
    updateShareBar();
    showToast("Updated");
  });
  try { Android.shareFetch(r.ip, r.code, cb); } catch (e) { delete window[cb]; }
}

function shareDisconnect() {
  if (!shareRemote) return;
  shareRemote = null;
  document.body.classList.remove("share-remote");
  updateShareBar();
  if (viewMode === "downloadFolder") goDownloads(); else renderDownloadsList();
  showToast("Disconnected");
}

function updateShareBar() {
  var bar = document.getElementById("shareBar");
  if (!bar) return;
  if (!shareRemote) { bar.classList.add("hidden"); bar.innerHTML = ""; return; }
  bar.classList.remove("hidden");
  bar.innerHTML = '<div class="sb-txt">\uD83D\uDCF1 Showing downloads of <b>' + escapeHtml(shareRemote.name) + '</b> (' + shareRemote.items.length + ' files)</div>'
    + '<button id="shareRefreshBtn">Refresh</button><button id="shareDiscBtn">Disconnect</button>';
  document.getElementById("shareRefreshBtn").addEventListener("click", shareRefresh);
  document.getElementById("shareDiscBtn").addEventListener("click", shareDisconnect);
}

// sharing was ON when the app was closed -> switch it on again
(function resumeSharingOnStart() {
  if (!shareIsHosting()) return;
  setTimeout(function () {
    try {
      var cb = registerTempCallback(function (res) { if (res && res.ok) pushShareData(); });
      Android.shareStart(cb);
    } catch (e) { }
  }, 2000);
})();

// ===================== COPY FROM ANOTHER DEVICE + PROGRESS POPUP =====================
var COPY_JOB_KEY = "dflix_copy_job";
var copyMerged = -1;
var xferHidden = {};

function openCopyPicker() {
  if (!copyPeer) return;
  var groups = [], byFolder = {};
  copyPeer.items.forEach(function (i) {
    if (!i.folderName) { groups.push({ label: i.displayName || i.name, items: [i] }); return; }
    var k = "f:" + i.folderName;
    if (!byFolder[k]) { byFolder[k] = { label: "\uD83D\uDCC1 " + i.folderName, items: [] }; groups.push(byFolder[k]); }
    byFolder[k].items.push(i);
  });
  var html = '<div class="confirm-title">Receive from ' + escapeHtml(copyPeer.name) + '</div><div class="sh-col" style="max-height:55vh;overflow-y:auto">'
    + shBtn("all", "Copy everything (" + copyPeer.items.length + " files)", "primary");
  var handlers = {
    all: function () { startCopy(copyPeer.items); },
    close: closeSharePanel
  };
  groups.forEach(function (g, n) {
    html += shBtn("g" + n, escapeHtml(g.label) + (g.items.length > 1 ? " (" + g.items.length + ")" : ""), "share-dev");
    handlers["g" + n] = function () { startCopy(g.items); };
  });
  shSet(html + shBtn("close", "Close") + '</div>', handlers);
  document.getElementById("shareOverlay").classList.add("active");
}

function startCopy(items) {
  if (!copyPeer || !items.length) return;
  var fp = copyPeer.folderPosters || {}, keys = {}, folders = {};
  function addKey(v) { if (v && String(v).indexOf("data:") !== 0) keys[v] = true; }
  items.forEach(function (i) {
    addKey(i.posterKey); addKey(i.poster);
    if (i.folderName && fp[i.folderName]) { folders[i.folderName] = fp[i.folderName]; addKey(fp[i.folderName]); }
  });
  var job = {
    items: items.map(function (i) { return { id: i.id, name: i.name, size: i.size || 0 }; }),
    posters: Object.keys(keys)
  };
  var started = false;
  try {
    started = Android.shareCopyStart(copyPeer.ip, copyPeer.code, JSON.stringify(job));
  } catch (e) { showToast("Update the app to copy files"); return; }
  closeSharePanel();
  if (!started) { showToast("A copy is already running"); return; }
  try { localStorage.setItem(COPY_JOB_KEY, JSON.stringify({ items: items, folders: folders })); } catch (e) { }
  copyMerged = -1;
  xferHidden = {};
}

// adds finished files to this phone's Downloads, keeping folder / subfolder / order / thumbnails
function mergeCopied(finished) {
  if (!finished.length) return;
  var job = null;
  try { job = JSON.parse(localStorage.getItem(COPY_JOB_KEY) || "null"); } catch (e) { }
  if (!job || finished.length === copyMerged) return;
  var ok = {}, inJob = {}, old = {};
  finished.forEach(function (id) { ok[id] = true; });
  job.items.forEach(function (i) { inJob[i.id] = true; });
  var others = loadDownloadsLocal().filter(function (i) {
    if (inJob[i.id]) old[i.id] = i;
    return !inJob[i.id];
  });
  var mine = [];
  job.items.forEach(function (i) {
    if (!ok[i.id]) { if (old[i.id]) mine.push(old[i.id]); return; }
    var copy = {};
    for (var k in i) if (k !== "size") copy[k] = i[k];
    copy.status = "completed";
    mine.push(copy);
  });
  saveDownloads(mine.concat(others));
  Object.keys(job.folders).forEach(function (f) { saveDownloadFolderPoster(f, job.folders[f]); });
  copyMerged = finished.length;
  if (!shareRemote && viewMode === "downloads") renderDownloadsList();
}

function xferSize(b) {
  return b >= 1073741824 ? (b / 1073741824).toFixed(2) + " GB" : (b / 1048576).toFixed(1) + " MB";
}

function xferCard(title, s) {
  var pct = s.total > 0 ? Math.min(100, Math.floor(s.done * 100 / s.total)) : 0;
  var line = s.state === "done" ? "\u2705 Complete" : s.state === "cancelled" ? "Cancelled"
    : s.state === "error" ? "\u274C " + escapeHtml(s.error || "Failed") : s.state === "lost" ? "\u274C Connection lost"
    : "File " + s.index + " of " + s.count + (s.speed ? " \u00B7 " + xferSize(s.speed) + "/s" : "");
  return '<div class="confirm-title">' + escapeHtml(title) + '</div>'
    + '<div class="share-sub" style="word-break:break-word">' + escapeHtml(s.name || "") + '</div>'
    + '<div style="height:10px;border-radius:5px;background:rgba(255,255,255,0.15);overflow:hidden">'
    + '<div style="height:100%;background:#3d8bff;width:' + pct + '%"></div></div>'
    + '<div class="share-sub" style="margin-top:8px">' + pct + '% \u00B7 ' + xferSize(s.done) + ' / ' + xferSize(s.total)
    + '<br>' + line + '</div>';
}

function xferTick() {
  var mine = null, others = [];
  try {
    mine = JSON.parse(Android.shareCopyStatus());
    others = JSON.parse(Android.shareIncomingStatus());
  } catch (e) { return; }
  if (mine.finished) mergeCopied(mine.finished);
  if (mine.state === "done" || mine.state === "cancelled" || mine.state === "error") {
    try { localStorage.removeItem(COPY_JOB_KEY); } catch (e) { }
  }

  var html = "", shown = [], busy = false;
  if (mine.state !== "idle" && !xferHidden.me) {
    html = xferCard("\uD83D\uDCE5 Receiving", mine);
    shown.push("me");
    busy = mine.state === "copying";
  }
  others.forEach(function (s) {
    var k = "to:" + s.dev;
    if (s.state === "copying") delete xferHidden[k + ":end"];
    if (xferHidden[s.state === "copying" ? k : k + ":end"]) return;
    html += xferCard("\uD83D\uDCE4 Sending to " + s.dev, s);
    shown.push(s.state === "copying" ? k : k + ":end");
  });

  var ov = document.getElementById("xferOverlay");
  if (!html) { if (ov) ov.classList.remove("active"); return; }
  ov.xferShown = shown;
  document.getElementById("xferBody").innerHTML = html;
  document.getElementById("xferCancel").style.display = busy ? "" : "none";
  ov.classList.add("active");
}

function hideXfer() {
  var ov = document.getElementById("xferOverlay");
  if (!ov) return;
  (ov.xferShown || []).forEach(function (k) { xferHidden[k] = true; });
  ov.classList.remove("active");
}

setInterval(xferTick, 1000);

// ===================== SEARCH HOME: recent searches + TMDB trending =====================
var RECENT_KEY = "dflix_recent_searches";
var TREND_KEY = "dflix_trending_cache";
var TREND_TMDB_KEY = "16b0f944d64a43298cf3ce5fc5852ffb";   // same key as TmdbHelper.java
var searchIdleDefault = searchIdleState.innerHTML;
var trendData = null, trendLoading = false;

function loadRecent() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch (e) { return []; }
}
function saveRecent(word) {
  word = String(word || "").trim();
  if (word.length < 2 || word.charAt(0) === "#") return;
  var list = loadRecent().filter(function (w) { return w.toLowerCase() !== word.toLowerCase(); });
  list.unshift(word);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 10))); } catch (e) { }
}

function runSearchFor(word) {
  searchInput.value = word;
  searchInput.dispatchEvent(new Event("input"));
  searchBody.scrollTop = 0;
}

function renderSearchHome() {
  var recent = loadRecent(), html = "";
  var head = "padding:14px 16px 8px;font-size:15px;font-weight:700;color:#fff";
  var chip = "background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.14);color:#eee;border-radius:20px;padding:8px 14px;font-size:13px";
  if (recent.length) {
    html += '<div style="' + head + '">Recent Searches</div><div style="display:flex;flex-wrap:wrap;gap:8px;padding:0 16px 6px">';
    recent.forEach(function (w) {
      html += '<button class="recent-chip" style="' + chip + '" data-word="' + escapeHtml(w) + '">\uD83D\uDD52 ' + escapeHtml(w) + '</button>';
    });
    html += '<button class="recent-clear" style="' + chip + ';color:#00e5ff">\u2715 Clear</button></div>';
  }
  [["movie", "\uD83D\uDD25 Trending Movies"], ["tv", "\uD83D\uDCFA Trending Series"]].forEach(function (s) {
    var items = onlineOn() && trendData && trendData[s[0]];
    if (!items || !items.length) return;
    html += '<div style="' + head + '">' + s[1] + '</div><div class="movie-grid">';
    items.forEach(function (m) {
      html += '<div class="grid-card trend-card" tabindex="0" data-title="' + escapeHtml(m.title) + '">'
        + '<img class="thumb" loading="lazy" alt="" src="https://image.tmdb.org/t/p/w342' + escapeHtml(m.poster) + '">'
        + '<div class="grid-name">' + escapeHtml(m.title) + '</div></div>';
    });
    html += '</div>';
  });
  searchIdleState.className = html ? "" : "state-screen";
  html = html || searchIdleDefault;
  if (searchIdleState.lastHtml === html) return;     // no re-render, TV focus stays put
  searchIdleState.lastHtml = html;
  searchIdleState.innerHTML = html;
}

function loadTrending() {
  if (!trendData) {
    try { trendData = JSON.parse(localStorage.getItem(TREND_KEY) || "null"); } catch (e) { }
  }
  if (trendLoading || (trendData && Date.now() - trendData.at < 6 * 3600 * 1000)) return;
  trendLoading = true;
  function get(type) {
    return tmdbGet("/3/trending/" + type + "/week?api_key=" + TREND_TMDB_KEY)
      .then(function (d) {
        return (d.results || []).filter(function (m) { return !m.adult && m.poster_path; }).slice(0, 12)
          .map(function (m) { return { title: m.title || m.name, poster: m.poster_path }; });
      });
  }
  Promise.all([get("movie"), get("tv")]).then(function (res) {
    trendLoading = false;
    trendData = { at: Date.now(), movie: res[0], tv: res[1] };
    try { localStorage.setItem(TREND_KEY, JSON.stringify(trendData)); } catch (e) { }
    renderSearchHome();
  }).catch(function () { trendLoading = false; });    // offline: keep old cache
}

searchIdleState.addEventListener("click", function (e) {
  var el = e.target.closest(".recent-chip, .recent-clear, .trend-card");
  if (!el) return;
  if (el.classList.contains("recent-clear")) {
    try { localStorage.removeItem(RECENT_KEY); } catch (er) { }
    renderSearchHome();
  } else if (el.classList.contains("recent-chip")) {
    saveRecent(el.getAttribute("data-word"));
    runSearchFor(el.getAttribute("data-word"));
  } else {
    // "Name: Subtitle" -> search the main name, folder names rarely have the subtitle
    runSearchFor(el.getAttribute("data-title").split(":")[0].trim());
  }
});

// a result was opened -> remember what was typed
searchBody.addEventListener("click", function (e) {
  if (e.target.closest(".grid-card:not(.trend-card)")) saveRecent(searchInput.value);
}, true);
searchInput.addEventListener("keydown", function (e) {
  if (e.key === "Enter") saveRecent(searchInput.value);
});


// =========================================================================
// HYBRID DRIVE + TMDB EMBED FALLBACK (web.nxsha.app)
// =========================================================================
var TMDB_FALLBACK_SEQ = 0;

function getTmdbKeySafe() {
  try {
    if (window.Android && typeof Android.getTmdbApiKey === "function") {
      var k = Android.getTmdbApiKey();
      if (k && k.trim()) return k.trim();
    }
  } catch (e) {}
  return "16b0f944d64a43298cf3ce5fc5852ffb";
}

// Link pattern admin panel se aata hai (Firebase /embed_config)
function validEmbedServer(c) {
  return !!(c && /^https:\/\/[^\/\s]+$/.test(c.host || "") &&
    /^\/.*\{id\}/.test(c.movie || "") && /^\/.*\{id\}/.test(c.tv || "") &&
    c.tv.indexOf("{season}") > -1 && c.tv.indexOf("{episode}") > -1);
}

// naya format {servers:[...]} aur purana ek-link format dono chalte hain
function embedServers(c) {
  var list = c && Array.isArray(c.servers) ? c.servers : [c];
  return list.filter(validEmbedServer);
}

function closeServerPicker() {
  document.getElementById("serverOverlay").classList.remove("active");
}

function pickEmbedServer(list, done) {
  if (list.length === 1) return done(list[0]);
  var box = document.getElementById("serverList");
  box.textContent = "";
  list.forEach(function (s, i) {
    var btn = document.createElement("button");
    btn.className = "confirm-btn";
    btn.style.cssText = "display:block;width:100%;margin-bottom:8px;";
    btn.textContent = s.name || "Server " + (i + 1);
    btn.onclick = function () { closeServerPicker(); done(s); };
    box.appendChild(btn);
  });
  document.getElementById("serverOverlay").classList.add("active");
}

function loadEmbedConfig() {
  var cached = {};
  try { cached = JSON.parse(localStorage.getItem("dflix_embed_config")) || {}; } catch (e) {}
  var net = fetch(FIREBASE_DB_URL + "/embed_config.json?t=" + Date.now(), { cache: "no-store" })
    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(function (c) {
      c = c || {};
      try { localStorage.setItem("dflix_embed_config", JSON.stringify(c)); } catch (e) {}
      return c;
    })
    .catch(function () { return cached; });
  var slow = new Promise(function (res) { setTimeout(function () { res(cached); }, 2500); });
  return Promise.race([net, slow]);
}

function embedToast(msg) {
  var t = document.createElement("div");
  t.textContent = msg;
  t.style.cssText = "position:fixed;left:50%;bottom:90px;transform:translateX(-50%);z-index:100000;background:#222;color:#fff;padding:10px 18px;border-radius:8px;white-space:nowrap;";
  document.body.appendChild(t);
  setTimeout(function () { t.remove(); }, 3000);
}

// Pehle server chuno. Server na ho to aage kuch nahi khulta.
function chooseServer(done) {
  loadEmbedConfig().then(function (cfg) {
    if (cfg.enabled === false) return embedToast("Online streaming abhi band hai");
    var list = embedServers(cfg);
    if (!list.length) return embedToast("No Server Available");
    pickEmbedServer(list, done);
  });
}

function openEmbedStream(tmdbId, mediaType, title, season, episode, server) {
  if (!onlineOn()) return embedToast("Settings me Online Server ON karo");
  if (!server) {
    return chooseServer(function (s) {
      openEmbedStream(tmdbId, mediaType, title, season, episode, s);
    });
  }
  var isTv = mediaType === "tv";
  var fullTitle = isTv
    ? (title || "Series") + " S" + (season || 1) + "E" + (episode || 1)
    : (title || "Movie");
  var url = server.host + (isTv ? server.tv : server.movie)
    .split("{id}").join(encodeURIComponent(tmdbId))
    .split("{season}").join(season || 1)
    .split("{episode}").join(episode || 1);
  try {
    if (window.Android && typeof Android.openEmbedPlayer === "function") {
      Android.openEmbedPlayer(url, fullTitle, String(tmdbId), mediaType);
      return;
    }
  } catch (e) {}
  window.open(url, "_blank");
}

function showTvEpisodeModal(tmdbId, showTitle, server) {
  var old = document.getElementById("dflixTmdbTvModal");
  if (old) old.remove();

  var overlay = document.createElement("div");
  overlay.id = "dflixTmdbTvModal";
  overlay.style.cssText = "position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.88);display:flex;align-items:center;justify-content:center;padding:16px;";

  var box = document.createElement("div");
  box.style.cssText = "width:100%;max-width:440px;max-height:85vh;overflow-y:auto;background:#050505;border:1px solid #00d2ff55;border-radius:14px;padding:16px;color:#fff;font-family:sans-serif;box-shadow:0 0 28px rgba(0,210,255,0.18);";

  box.innerHTML =
    '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">' +
      '<div style="font-size:15px;font-weight:700;color:#00d2ff;">' + (showTitle || "Web Series") + '</div>' +
      '<button id="tvModalCloseBtn" style="background:transparent;border:1px solid #333;color:#fff;border-radius:8px;padding:4px 10px;cursor:pointer;">✕</button>' +
    '</div>' +
    '<div style="margin-bottom:10px;display:flex;gap:8px;align-items:center;">' +
      '<label style="font-size:12px;color:#aaa;">Season:</label>' +
      '<select id="tvModalSeasonSel" style="flex:1;background:#111;color:#fff;border:1px solid #333;border-radius:8px;padding:6px 8px;"></select>' +
    '</div>' +
    '<div id="tvModalEpList" style="display:flex;flex-direction:column;gap:8px;">' +
      '<div style="font-size:12px;color:#888;">Loading seasons...</div>' +
    '</div>';

  overlay.appendChild(box);
  document.body.appendChild(overlay);

  document.getElementById("tvModalCloseBtn").onclick = function () { overlay.remove(); };
  overlay.onclick = function (e) { if (e.target === overlay) overlay.remove(); };

  var apiKey = getTmdbKeySafe();
  var seasonSel = document.getElementById("tvModalSeasonSel");
  var epList = document.getElementById("tvModalEpList");

  function loadEpisodes(seasonNum) {
    epList.innerHTML = '<div style="font-size:12px;color:#888;">Loading Season ' + seasonNum + ' episodes...</div>';
    tmdbGet("/3/tv/" + tmdbId + "/season/" + seasonNum + "?api_key=" + encodeURIComponent(apiKey))
      .then(function (sData) {
        var eps = (sData && sData.episodes) ? sData.episodes : [];
        if (!eps.length) {
          epList.innerHTML = '<div style="font-size:12px;color:#888;">No episodes found.</div>';
          return;
        }
        epList.innerHTML = "";
        eps.forEach(function (ep) {
          var row = document.createElement("button");
          row.style.cssText = "text-align:left;background:#111;border:1px solid #222;color:#fff;border-radius:10px;padding:10px 12px;cursor:pointer;display:flex;justify-content:space-between;align-items:center;";
          row.innerHTML =
            '<span><strong style="color:#00d2ff;">E' + ep.episode_number + '</strong> &middot; ' + (ep.name || ("Episode " + ep.episode_number)) + '</span>' +
            '<span style="font-size:11px;color:#00d2ff;">Play ▶</span>';
          row.onclick = function () {
            overlay.remove();
            openEmbedStream(tmdbId, "tv", showTitle, seasonNum, ep.episode_number, server);
          };
          epList.appendChild(row);
        });
      })
      .catch(function () {
        epList.innerHTML = '<div style="font-size:12px;color:#e50914;">Failed to load episodes.</div>';
      });
  }

  // Seasons aur Season 1 ke episodes ek hi request me
  tmdbGet("/3/tv/" + tmdbId + "?api_key=" + encodeURIComponent(apiKey) + "&append_to_response=season/1")
    .then(function (tvData) {
      if (tvData && tvData["season/1"]) {
        TMDB_CACHE["/3/tv/" + tmdbId + "/season/1?api_key=" + encodeURIComponent(apiKey)] = Promise.resolve(tvData["season/1"]);
      }
      var seasons = (tvData && tvData.seasons) ? tvData.seasons.filter(function (s) { return s.season_number >= 1; }) : [];
      if (!seasons.length) seasons = [{ season_number: 1, name: "Season 1" }];
      seasonSel.innerHTML = "";
      seasons.forEach(function (s) {
        var opt = document.createElement("option");
        opt.value = s.season_number;
        opt.textContent = s.name || ("Season " + s.season_number);
        seasonSel.appendChild(opt);
      });
      seasonSel.onchange = function () { loadEpisodes(parseInt(seasonSel.value, 10) || 1); };
      loadEpisodes(seasons[0].season_number);
    })
    .catch(function () {
      seasonSel.innerHTML = '<option value="1">Season 1</option>';
      loadEpisodes(1);
    });
}

function normalizeTitleForMatch(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/\.(mkv|mp4|avi|mov|wmv|flv|webm|m4v|ts|3gp)$/i, "")
    .replace(/[\[\(\{][^\[\]\(\)\{\}]*[\]\)\}]/g, " ")
    .replace(/\b(1080p|720p|480p|2160p|4k|8k|hdcam|hdrip|dvdrip|webrip|web[\s._-]?dl|bluray|blu[\s._-]?ray|brrip|bdrip|hdtv|x264|x265|hevc|dual[\s._-]?audio|hindi|english|tamil|telugu|dubbed|esubs?|season\s?\d+|s\d{1,2}\s?e\d{1,3})\b/gi, " ")
    .replace(/\b(19\d{2}|20\d{2})\b/g, " ")
    .trim();
}

// Ek baar aaya data memory me rakho: dobara kholne par turant dikhega
var TMDB_CACHE = {};
function tmdbGet(path) {
  if (!TMDB_CACHE[path]) {
    TMDB_CACHE[path] = tmdbRequest(path);
    TMDB_CACHE[path].catch(function () { delete TMDB_CACHE[path]; });
  }
  return TMDB_CACHE[path];
}

var TMDB_CB = 0;
function tmdbRequest(path) {
  if (!(window.Android && typeof Android.tmdbGet === "function")) {
    return fetch("https://api.themoviedb.org" + path).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }
  return new Promise(function (resolve, reject) {
    var name = "tmdbCb_" + (++TMDB_CB);
    var timer = setTimeout(function () { delete window[name]; reject(new Error("Timeout")); }, 45000);
    window[name] = function (body) {
      clearTimeout(timer);
      delete window[name];
      try {
        if (body === null) throw new Error("Network/DNS error");
        resolve(JSON.parse(body));
      } catch (e) { reject(e); }
    };
    Android.tmdbGet(path, name);
  });
}

// Compare titles: ignore case/punctuation, keep Hindi and other scripts
function tmdbKeyOf(str) {
  return String(str || "").toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['\u2019]/g, "")
    .replace(/[\x00-\x2f\x3a-\x40\x5b-\x60\x7b-\x7f]+/g, " ")
    .trim();
}

// "Pathaan 2023 1080p" -> {text: "Pathaan", year: "2023"}
function parseTmdbQuery(kw) {
  var year = "";
  var text = kw.replace(/\b(480p|720p|1080p|2160p|4k|web[\s.-]?dl|webrip|bluray|hdrip|x264|x265|hevc|s\d{1,2}\s?e\d{1,3})\b/gi, " ")
    .replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
  var m = text.match(/^(.+?)\s*\(?\b((?:19|20)\d{2})\b\)?$/);
  if (m) { text = m[1].trim(); year = m[2]; }
  return { text: text || kw, year: year };
}

// Exact title first, then "starts with", then whole-word, then the rest
function rankTmdb(items, q) {
  var want = tmdbKeyOf(q.text), full = tmdbKeyOf(q.text + " " + q.year);
  function score(it) {
    var best = 0;
    [it.title, it.name, it.original_title, it.original_name].forEach(function (n) {
      var t = tmdbKeyOf(n), v = 0;
      if (!t) return;
      if (t === full || t === want) v = 100;
      else if (t.indexOf(want + " ") === 0) v = 70;
      else if ((" " + t + " ").indexOf(" " + want + " ") !== -1) v = 50;
      else if (t.indexOf(want) === 0) v = 40;
      else if (t.indexOf(want) !== -1) v = 20;
      if (v > best) best = v;
    });
    if (q.year && String(it.release_date || it.first_air_date || "").slice(0, 4) === q.year) best += 60;
    return best;
  }
  return items.map(function (it) { return { it: it, s: score(it) }; })
    .sort(function (a, b) { return b.s - a.s || (b.it.popularity || 0) - (a.it.popularity || 0); })
    .map(function (x) { return x.it; });
}

// Two result pages, plus a year-filtered movie/TV search when a year was typed
function searchTmdbRanked(q, apiKey) {
  var base = "?api_key=" + encodeURIComponent(apiKey) + "&include_adult=false&query=" + encodeURIComponent(q.text);
  function get(path, type) {
    return tmdbGet(path).then(function (d) {
      return (d.results || []).map(function (it) { if (type) it.media_type = type; return it; });
    });
  }
  var extra = [];   // page 2 hata diya: sirf 12 result dikhte hain
  if (q.year) {
    extra.push(get("/3/search/movie" + base + "&primary_release_year=" + q.year, "movie"));
    extra.push(get("/3/search/tv" + base + "&first_air_date_year=" + q.year, "tv"));
  }
  return Promise.all([get("/3/search/multi" + base)].concat(extra.map(function (p) {
    return p.catch(function () { return []; });
  }))).then(function (lists) {
    var seen = {}, all = [];
    lists.forEach(function (list) {
      list.forEach(function (it) {
        var key = it.media_type + it.id;
        if ((it.media_type !== "movie" && it.media_type !== "tv") || seen[key]) return;
        seen[key] = true;
        all.push(it);
      });
    });
    return rankTmdb(all, q);
  });
}

var tmdbDebounce = null;
function searchTmdbFallback(keyword, driveFiles) {
  var kw = String(keyword || "").trim();
  if (kw.length < 2 || !onlineOn()) return;
  var mySeq = ++TMDB_FALLBACK_SEQ;

  var existing = document.getElementById("dflixTmdbFallbackSection");
  if (existing) existing.remove();

  var section = document.createElement("div");
  section.id = "dflixTmdbFallbackSection";
  section.style.cssText = "margin-top:18px;padding:12px 4px;border-top:1px solid #1e1e1e;";
  section.innerHTML =
    '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;padding:0 6px;">' +
      '<span style="font-size:13px;font-weight:700;color:#00d2ff;">Online Stream (TMDB)</span>' +
      '<span style="font-size:10px;color:#aaa;border:1px solid #00d2ff55;border-radius:999px;padding:2px 8px;">Embed</span>' +
    '</div>' +
    '<div id="dflixTmdbFallbackGrid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(115px,1fr));gap:10px;padding:0 6px;">' +
      '<div class="state-screen" style="grid-column:1/-1;"><div class="spinner"></div><div class="msg">Loading...</div></div>' +
    '</div>';

  if (typeof searchBody !== "undefined" && searchBody) {
    searchBody.appendChild(section);
  } else {
    return;
  }

  var apiKey = getTmdbKeySafe();
  var q = parseTmdbQuery(kw);

  // wait for typing to pause, so half-typed words don't fire requests
  clearTimeout(tmdbDebounce);
  tmdbDebounce = setTimeout(function () {
  if (mySeq !== TMDB_FALLBACK_SEQ) return;
  searchTmdbRanked(q, apiKey)
    .then(function (rawItems) {
      if (mySeq !== TMDB_FALLBACK_SEQ) return;
      var grid = document.getElementById("dflixTmdbFallbackGrid");
      if (!grid) return;

      // show every TMDB match, including titles that are also on Drive
      var items = rawItems.slice(0, 12);

      if (!items.length) {
        grid.innerHTML = '<div style="font-size:12px;color:#888;">No TMDB matches found for "' + escapeHtml(kw) + '".</div>';
        return;
      }

      grid.innerHTML = "";
      items.forEach(function (it) {
        var isTv = it.media_type === "tv";
        var title = isTv ? (it.name || it.original_name || "Untitled") : (it.title || it.original_title || "Untitled");
        var year = ((isTv ? it.first_air_date : it.release_date) || "").slice(0, 4);
        var poster = it.poster_path ? ("https://image.tmdb.org/t/p/w342" + it.poster_path) : "";

        var card = document.createElement("div");
        card.style.cssText = "background:#0a0a0a;border:1px solid #1f1f1f;border-radius:10px;overflow:hidden;cursor:pointer;display:flex;flex-direction:column;";
        card.innerHTML =
          '<div style="position:relative;aspect-ratio:2/3;background:#111;">' +
            (poster ? '<img src="' + poster + '" style="width:100%;height:100%;object-fit:cover;display:block;" loading="lazy"/>' : '') +
            '<span style="position:absolute;top:6px;left:6px;font-size:9px;font-weight:700;background:rgba(0,0,0,0.78);color:#00d2ff;border:1px solid #00d2ff66;border-radius:4px;padding:2px 5px;">' + (isTv ? "TV" : "MOVIE") + '</span>' +
          '</div>' +
          '<div style="padding:7px 8px;">' +
            '<div style="font-size:11px;font-weight:600;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(title) + '</div>' +
            '<div style="font-size:10px;color:#888;margin-top:2px;">' + (year || "Embed") + ' &bull; Online</div>' +
          '</div>';

        card.onclick = function () {
          if (isTv) {
            chooseServer(function (s) { showTvEpisodeModal(it.id, title, s); });
          } else {
            openEmbedStream(it.id, "movie", title);
          }
        };
        grid.appendChild(card);
      });
    })
    .catch(function (err) {
      if (mySeq !== TMDB_FALLBACK_SEQ) return;
      var grid = document.getElementById("dflixTmdbFallbackGrid");
      if (grid) {
        var reason = (err && err.message) || "Network/DNS error";
        grid.innerHTML = '<div style="font-size:12px;color:#e50914;">TMDB search failed (' + reason + '). Check internet/VPN.</div>';
      }
    });
  }, 200);
}


function syncEmbedDownloads(jsonStr) {
  try {
    var arr = JSON.parse(jsonStr || "[]");
    if (!arr || !arr.length) return;
    arr.forEach(function (it) {
      if (!it || !it.id) return;
      upsertDownloadEntry(Object.assign({
        id: it.id,
        name: it.name || "D-FLIX Video.mp4",
        isFolder: false,
        status: it.status || "downloading",
        received: it.received || 0,
        total: it.total || 0,
        speed: it.speed || 0,
        errorMsg: it.errorMsg || "",
        ts: it.ts || Date.now()
      }, it.poster ? { poster: it.poster } : {}));
    });
    if (viewMode === "downloads") renderDownloadsList();
  } catch (e) {}
}
window.syncEmbedDownloads = syncEmbedDownloads;

// ==========================================================================
// TMDB: HOME BANNER + MOVIE TAB CATEGORIES
// ==========================================================================
function tmdbDay(daysAgo) {
  return new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 10);
}

function tmdbList(path, params) {
  return tmdbGet(path + "?api_key=" + encodeURIComponent(getTmdbKeySafe()) + "&include_adult=false" + (params || ""))
    .then(function (d) { return (d.results || []).filter(function (m) { return !m.adult; }); });
}

function playTmdbItem(id, type, title) {
  if (type === "tv") chooseServer(function (s) { showTvEpisodeModal(id, title, s); });
  else openEmbedStream(id, "movie", title);
}

function onlineOn() { return getBool_("p_online", true); }

function loadTmdbHero() {
  resetHeroState();
  if (!onlineOn()) { heroTagEl.textContent = "LOADING"; heroPlayBtn.onclick = function () { }; return; }
  var session = heroSession;
  heroTagEl.textContent = "LOADING";
  heroPlayBtn.onclick = function () { };
  function safe(p) { return p.catch(function () { return []; }); }
  Promise.all([
    safe(tmdbList("/3/discover/movie", "&region=IN&sort_by=popularity.desc&primary_release_date.gte=" + tmdbDay(75) + "&primary_release_date.lte=" + tmdbDay(0))),
    safe(tmdbList("/3/discover/tv", "&sort_by=popularity.desc&first_air_date.gte=" + tmdbDay(120) + "&first_air_date.lte=" + tmdbDay(0))),
    safe(tmdbList("/3/trending/movie/week")),
    safe(tmdbList("/3/trending/tv/week"))
  ]).then(function (lists) {
    if (session !== heroSession) return;
    var info = [["NEW MOVIE", "movie"], ["NEW SERIES", "tv"], ["TRENDING MOVIE", "movie"], ["TRENDING SERIES", "tv"]];
    var seen = {};
    // baari-baari se: 2 new movie/series + 2 trending, phir agla set
    for (var r = 0; r < 20 && heroCandidates.length < HERO_MAX_CANDIDATES; r++) {
      lists.forEach(function (list, k) {
        var m = list[r], type = info[k][1];
        if (!m || !m.backdrop_path || seen[type + m.id] || heroCandidates.length >= HERO_MAX_CANDIDATES) return;
        seen[type + m.id] = true;
        heroCandidates.push({ id: m.id, type: type, name: m.title || m.name, rowTitle: info[k][0],
          poster: "https://image.tmdb.org/t/p/w780" + m.backdrop_path });
      });
    }
    if (!heroCandidates.length) { setHeroComingSoon(); return; }
    showHeroCandidate(0);
    renderHeroDots();
    resumeHeroCarousel();
  });
}

// m = movie filter, t = series filter (null = is type me category nahi hoti)
var MOVIE_CATS = [
  { n: "\uD83D\uDD25 Trending", trend: true, m: "", t: "" },
  { n: "Bollywood", m: "&with_original_language=hi&with_origin_country=IN", t: "&with_original_language=hi&with_origin_country=IN" },
  { n: "South", m: "&with_original_language=ta%7Cte%7Cml%7Ckn", t: "&with_original_language=ta%7Cte%7Cml%7Ckn" },
  { n: "Hollywood", m: "&with_original_language=en&with_origin_country=US&without_genres=16", t: "&with_original_language=en&with_origin_country=US&without_genres=16" },
  { n: "Anime", m: "&with_original_language=ja&with_genres=16", t: "&with_original_language=ja&with_genres=16" },
  { n: "Animation", m: "&with_genres=16&with_original_language=en", t: "&with_genres=16&with_original_language=en" },
  { n: "Korean", m: "&with_original_language=ko", t: "&with_original_language=ko" },
  { n: "Punjabi", m: "&with_original_language=pa", t: "&with_original_language=pa" },
  { n: "Action", m: "&with_genres=28", t: "&with_genres=10759" },
  { n: "Comedy", m: "&with_genres=35", t: "&with_genres=35" },
  { n: "Horror", m: "&with_genres=27", t: null },
  { n: "Romance", m: "&with_genres=10749", t: null },
  { n: "Thriller", m: "&with_genres=53", t: null },
  { n: "Sci-Fi", m: "&with_genres=878", t: "&with_genres=10765" },
  { n: "Crime", m: "&with_genres=80", t: "&with_genres=80" },
  { n: "Family", m: "&with_genres=10751", t: "&with_genres=10751" },
  { n: "Documentary", m: "&with_genres=99", t: "&with_genres=99" },
  { n: "\uD83D\uDCC1 My Drive", drive: true, m: "", t: "" }
];
var movieCat = 0, movieType = "movie", movieSeq = 0, movieObserver = null;
// har category ka emoji aur rang (MOVIE_CATS ke order me)
var CAT_LOOK = [
  ["\uD83D\uDD25", 12], ["\uD83C\uDFAC", 335], ["\uD83C\uDF34", 145], ["\uD83C\uDF1F", 220], ["\u2694\uFE0F", 285], ["\uD83E\uDDF8", 40],
  ["\uD83C\uDF38", 315], ["\uD83E\uDD41", 28], ["\uD83D\uDCA5", 0], ["\uD83D\uDE02", 48], ["\uD83D\uDC7B", 260], ["\u2764\uFE0F", 345],
  ["\uD83D\uDD2A", 200], ["\uD83D\uDE80", 190], ["\uD83D\uDD75\uFE0F", 230], ["\uD83D\uDC6A", 100], ["\uD83C\uDF0D", 170], ["\uD83D\uDCC1", 210]
];

function renderMovieCategories() {
  var chips = MOVIE_CATS.map(function (c, i) {
    if (movieType === "tv" && c.t === null) return "";
    return '<button class="cat-chip cat-tile' + (i === movieCat ? " active" : "") + '" data-cat="' + i + '" style="--h:' + CAT_LOOK[i][1] + '">'
      + '<span>' + CAT_LOOK[i][0] + '</span>' + c.n.replace(/^(\uD83D\uDD25|\uD83D\uDCC1) /, "") + '</button>';
  }).join("");
  contentEl.innerHTML =
    '<div class="cat-types">' +
      '<button class="cat-chip' + (movieType === "movie" ? " active" : "") + '" data-type="movie">Movies</button>' +
      '<button class="cat-chip' + (movieType === "tv" ? " active" : "") + '" data-type="tv">Series</button>' +
    '</div><div class="cat-bar">' + chips + '</div><div id="catBody"></div>';

  contentEl.querySelectorAll(".cat-chip").forEach(function (b) {
    b.onclick = function () {
      var type = b.getAttribute("data-type");
      if (type) {
        movieType = type;
        if (type === "tv" && MOVIE_CATS[movieCat].t === null) movieCat = 0;
        renderMovieCategories();
        return;
      }
      movieCat = parseInt(b.getAttribute("data-cat"), 10);
      contentEl.querySelectorAll(".cat-bar .cat-chip").forEach(function (x) { x.classList.toggle("active", x === b); });
      showMovieCategory();
    };
  });
  showMovieCategory();
}

function showMovieCategory() {
  var cat = MOVIE_CATS[movieCat], type = movieType, seq = ++movieSeq;
  var body = document.getElementById("catBody");
  if (!body) return;
  if (movieObserver) { movieObserver.disconnect(); movieObserver = null; }
  // naya box har baar: purani category ka late data yahan nahi aayega
  var box = document.createElement("div");
  body.innerHTML = "";
  body.appendChild(box);

  if (cat.drive) {
    loadCategoryFolders(["Bollywood", "Hollywood", "Fast and Furious", "Mission Impossible"], "My Drive", true, MOVIE_TAB_EXTRA_PATHS, box);
    return;
  }

  box.innerHTML = '<div class="movie-grid"></div><div class="cat-foot"><button class="cat-chip">Loading...</button></div>';
  var grid = box.firstChild, more = box.querySelector(".cat-foot button");
  var page = 0, busy = false, seen = {};

  function load() {
    if (busy) return;
    busy = true;
    more.textContent = "Loading...";
    var dateKey = type === "tv" ? "first_air_date" : "primary_release_date";
    var req = cat.trend
      ? tmdbList("/3/trending/" + type + "/week", "&page=" + (page + 1))
      : tmdbList("/3/discover/" + type, "&sort_by=popularity.desc&" + dateKey + ".lte=" + tmdbDay(0) + (type === "tv" ? cat.t : cat.m) + "&page=" + (page + 1));
    req.then(function (items) {
      if (seq !== movieSeq) return;
      busy = false;
      page++;
      items.forEach(function (m) {
        if (!m.poster_path || seen[m.id]) return;
        seen[m.id] = true;
        var title = m.title || m.name || "Untitled";
        var card = document.createElement("div");
        card.className = "grid-card";
        card.tabIndex = 0;
        card.innerHTML = '<img class="thumb" loading="lazy" alt="" src="https://image.tmdb.org/t/p/w342' + escapeHtml(m.poster_path) + '">'
          + '<div class="grid-name">' + escapeHtml(title) + '</div>';
        card.onclick = function () { playTmdbItem(m.id, type, title); };
        grid.appendChild(card);
      });
      if (!items.length || page >= 500) {
        more.textContent = grid.children.length ? "Bas itna hi" : "Kuch nahi mila";
        more.onclick = null;
      } else {
        more.textContent = movieObserver ? "Loading..." : "Load More";
        // dobara observe: footer abhi bhi screen pe ho to agla page turant aaye
        if (movieObserver) { movieObserver.unobserve(box.lastChild); movieObserver.observe(box.lastChild); }
      }
    }).catch(function () {
      if (seq !== movieSeq) return;
      busy = false;
      more.textContent = "Load nahi hua - Retry";
    });
  }

  more.onclick = load;
  if (window.IntersectionObserver) {
    movieObserver = new IntersectionObserver(function (entries) {
      // end ya error ke baad auto load band
      if (page && entries[entries.length - 1].isIntersecting && more.textContent === "Loading..." && more.onclick) load();
    }, { rootMargin: "600px" });
    movieObserver.observe(box.lastChild);
  }
  load();
}
