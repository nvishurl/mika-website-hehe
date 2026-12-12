(function () {
  "use strict";

  var CFG = window.SITE_CONFIG || {};
  var TG = CFG.telegram || {};
  var STORE_KEY = "menu-cart-v1";
  var COMMENT_KEY = "menu-comment-v1";
  var TG_TEXT_LIMIT = 4000;   // лимит Telegram — 4096 символов
  var URL_LIMIT = 10000;      // длина закодированного текста, которую ещё можно передать в ссылке t.me
  var MAX_QTY = 20;

  var $ = function (id) { return document.getElementById(id); };
  var reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  var MENU = [];
  var cart = [];
  var ready = false;

  // ---------- Хранилище (может быть недоступно — не ломаемся) ----------
  function load(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ничего */ }
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function cssEsc(s) {
    return window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/["\\\]\[]/g, "\\$&");
  }
  function findDish(id) {
    for (var i = 0; i < MENU.length; i++) if (MENU[i].id === id) return MENU[i];
    return null;
  }

  // ============================================================
  //  ЗАГРУЗКА БЛЮД ИЗ ПАПОК dishes/<папка>/dish.js
  // ============================================================
  var registry = {};
  var listedFolders = {};

  // Вызывается из каждого dish.js
  window.addDish = function (d) {
    var s = document.currentScript;
    var folder = s && s.getAttribute("data-folder");
    if (!folder || !d || typeof d !== "object") return;
    registry[folder] = d;
  };

  function loadScript(src, folder) {
    return new Promise(function (resolve) {
      var s = document.createElement("script");
      var done = false;
      var finish = function () { if (!done) { done = true; resolve(); } };
      s.src = src;
      s.async = true;   // порядок не важен: блюда раскладываются по папкам, а не по очереди загрузки
      s.setAttribute("data-folder", folder);
      s.onload = finish;
      s.onerror = function () { console.warn("Не загрузилось блюдо:", src); finish(); };
      setTimeout(function () { if (!done) console.warn("Блюдо грузится слишком долго:", src); finish(); }, 10000);
      document.head.appendChild(s);
    });
  }

  function normalizeDish(folder, d) {
    if (!d) {
      console.warn("Блюдо не загрузилось (нет файла или ошибка в dish.js):", folder);
      return null;
    }
    if (typeof d.name !== "string" || !d.name.trim()) {
      console.warn("Пропускаю блюдо без названия в папке:", folder);
      return null;
    }
    var usedGroupIds = {};
    var groups = Array.isArray(d.groups) ? d.groups : [];
    groups = groups.map(function (g, i) {
      if (!g || !Array.isArray(g.options)) return null;
      var options = g.options.filter(function (o) { return typeof o === "string" && o.trim(); });
      if (!options.length) return null;
      var gid = typeof g.id === "string" && g.id ? g.id : "g" + i;
      if (usedGroupIds[gid]) gid = gid + "_" + i;   // одинаковые id склеили бы группы
      usedGroupIds[gid] = true;
      return {
        id: gid,
        title: typeof g.title === "string" && g.title ? g.title : "Выбор",
        hint: typeof g.hint === "string" ? g.hint : "",
        type: g.type === "many" ? "many" : "one",
        required: !!g.required,
        default: Array.isArray(g.default) ? g.default : [],
        options: options,
      };
    }).filter(Boolean);

    var photo = typeof d.photo === "string" ? d.photo.trim() : "";
    var photoUrl = "";
    if (photo) {
      if (/^(https?:)?\/\//.test(photo) || photo.indexOf("data:") === 0 || photo.charAt(0) === "/") {
        photoUrl = photo;   // полная ссылка или путь от корня сайта
      } else {
        var q = photo.indexOf("?");
        var path = q === -1 ? photo : photo.slice(0, q);
        var query = q === -1 ? "" : photo.slice(q);   // «photo.jpg?v=2» — чтобы сбросить кеш после замены
        photoUrl = "dishes/" + folder + "/" + path.split("/").map(encodeURIComponent).join("/") + query;
      }
    }
    return {
      id: folder,
      name: d.name.trim(),
      emoji: typeof d.emoji === "string" && d.emoji ? d.emoji : "🍽️",
      desc: typeof d.desc === "string" ? d.desc : "",
      photoUrl: photoUrl,
      // какую часть фото показывать, если оно обрезается: "center", "50% 80%" и т.п.
      photoPos: typeof d.photoPosition === "string" && /^[a-z0-9%. -]{1,40}$/i.test(d.photoPosition) ? d.photoPosition : "",
      groups: groups,
    };
  }

  // Метка времени в адресе: правки в dish.js и list.js видны сразу после
  // перезагрузки страницы, без «залипания» старой версии в кеше браузера.
  // (Фото кешируются как обычно — они тяжёлые.)
  var BUST = "?t=" + Date.now();

  function loadDishes() {
    return loadScript("dishes/list.js" + BUST, "").then(loadDishFiles);
  }

  // Разделы меню: [{ title, ids }]. DISH_LIST — либо объект
  // { "завтрак": [...], "обед": [...] }, либо старый простой список.
  var SECTIONS = [];

  function validFolder(f) {
    if (typeof f === "string" && /^[a-z0-9_-]+$/.test(f)) return true;
    console.warn("Имя папки блюда должно быть латиницей, маленькими буквами:", f);
    return false;
  }

  function readSections(raw) {
    var groups = [];
    if (Array.isArray(raw)) {
      groups.push({ title: "", ids: raw });
    } else if (raw && typeof raw === "object") {
      Object.keys(raw).forEach(function (title) {
        var ids = raw[title];
        if (!Array.isArray(ids)) {
          console.warn('Раздел «' + title + '» надо писать в квадратных скобках: ["pizza", "udon"]');
          ids = [];
        }
        groups.push({ title: title.trim(), ids: ids });
      });
    }
    return groups.map(function (g) {
      var seen = {};
      return {
        title: g.title,
        ids: g.ids.filter(function (f) {
          if (!validFolder(f) || seen[f]) return false;
          seen[f] = true;
          return true;
        }),
      };
    });
  }

  function loadDishFiles() {
    SECTIONS = readSections(window.DISH_LIST);
    var seen = {};
    var list = [];
    SECTIONS.forEach(function (s) {
      s.ids.forEach(function (f) { if (!seen[f]) { seen[f] = true; list.push(f); } });
    });
    return Promise.all(list.map(function (f) {
      return loadScript("dishes/" + f + "/dish.js" + BUST, f);
    })).then(function () {
      MENU = list.map(function (f) { return normalizeDish(f, registry[f]); }).filter(Boolean);
      listedFolders = {};
      list.forEach(function (f) { listedFolders[f] = true; });
    });
  }

  // ---------- Картинка блюда с запасным эмодзи ----------
  function mediaHTML(d, cls) {
    return (
      '<span class="media ' + cls + '">' +
        '<span class="media-emoji" aria-hidden="true">' + esc(d.emoji) + "</span>" +
        (d.photoUrl ? '<img src="' + esc(d.photoUrl) + '" alt="" loading="lazy" decoding="async"' +
          (d.photoPos ? ' style="object-position:' + esc(d.photoPos) + '"' : "") + ">" : "") +
      "</span>"
    );
  }
  // load/error не всплывают — ловим на этапе погружения
  document.addEventListener("load", function (e) {
    if (e.target.tagName === "IMG" && e.target.parentNode && e.target.parentNode.classList.contains("media")) {
      e.target.classList.add("loaded");
    }
  }, true);
  document.addEventListener("error", function (e) {
    if (e.target.tagName === "IMG" && e.target.parentNode && e.target.parentNode.classList.contains("media")) {
      e.target.parentNode.classList.add("no-photo");
      e.target.remove();
    }
  }, true);

  // ---------- Корзина: защита от битых данных ----------
  function newUid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function itemKey(dishId, options, note) { return JSON.stringify([dishId, options, note]); }

  function sanitizeItem(it) {
    if (!it || typeof it !== "object" || !findDish(it.dishId)) return null;
    var qty = Math.floor(Number(it.qty));
    if (!(qty > 0)) return null;
    var options = Array.isArray(it.options) ? it.options.filter(function (o) {
      return o && typeof o.title === "string" && Array.isArray(o.values);
    }).map(function (o) {
      return { title: o.title, values: o.values.map(String) };
    }) : [];
    var note = typeof it.note === "string" ? it.note : "";
    return {
      key: itemKey(it.dishId, options, note),
      uid: typeof it.uid === "string" && it.uid ? it.uid : newUid(),
      dishId: it.dishId, options: options, note: note,
      qty: Math.min(MAX_QTY, qty),
    };
  }

  // ---------- Заголовок страницы ----------
  if (CFG.title) document.title = CFG.title;

  // ============================================================
  //  МЕНЮ: слева разделы, справа плитки блюд
  // ============================================================
  var activeSection = -1;   // -1 — всё меню сразу, иначе номер раздела

  function counts() {
    var c = {};
    cart.forEach(function (it) { c[it.dishId] = (c[it.dishId] || 0) + it.qty; });
    return c;
  }

  function sectionDishes(s) { return s.ids.map(findDish).filter(Boolean); }

  // Разделы, в которых есть хоть одно блюдо, с их номерами
  function visibleSections() {
    var out = [];
    SECTIONS.forEach(function (s, idx) {
      var dishes = sectionDishes(s);
      if (dishes.length) out.push({ idx: idx, title: s.title, dishes: dishes });
    });
    return out;
  }

  function buildNav() {
    var secs = visibleSections().filter(function (s) { return s.title; });
    var nav = $("sideNav");
    if (!secs.length) { nav.innerHTML = ""; $("side").hidden = true; return; }
    $("side").hidden = false;
    var item = function (idx, title, n) {
      var on = idx === activeSection;
      return (
        '<li class="nav-item' + (on ? " open" : "") + '">' +
          '<button type="button" class="nav-sec" data-sec="' + idx + '"' + (on ? ' aria-current="true"' : "") + ">" +
            '<span class="nav-name">' + esc(title) + "</span>" +
            (n != null ? '<span class="nav-count">' + n + "</span>" +
              '<span class="nav-chev" aria-hidden="true"></span>' : "") +
          "</button>"
      );
    };
    var oldList = nav.querySelector(".nav-list");
    var keepLeft = oldList ? oldList.scrollLeft : 0;
    nav.innerHTML = '<ul class="nav-list">' +
      item(-1, "всё меню", null) + "</li>" +
      secs.map(function (s) {
        return item(s.idx, s.title, s.dishes.length) +
          (s.idx === activeSection
            ? '<ul class="nav-dishes">' + s.dishes.map(function (d) {
                return '<li><button type="button" data-dish-link="' + esc(d.id) + '">' + esc(d.name) + "</button></li>";
              }).join("") + "</ul>"
            : "") +
          "</li>";
      }).join("") +
    "</ul>";
    // на телефоне разделы — полоска с прокруткой: не сбрасываем её и
    // подкручиваем так, чтобы выбранный раздел был виден
    var list = nav.querySelector(".nav-list");
    var cur = nav.querySelector('[aria-current="true"]');
    list.scrollLeft = keepLeft;
    if (cur && list.scrollWidth > list.clientWidth) {
      var left = cur.offsetLeft - list.offsetLeft;
      if (left < list.scrollLeft) list.scrollLeft = left - 16;
      else if (left + cur.offsetWidth > list.scrollLeft + list.clientWidth) {
        list.scrollLeft = left + cur.offsetWidth - list.clientWidth + 16;
      }
    }
  }

  // Карточки строятся заново только при смене раздела, дальше меняются лишь бейджи
  function buildMenu() {
    var secs = visibleSections();
    if (!secs.some(function (s) { return s.idx === activeSection; })) activeSection = -1;
    var cur = secs.filter(function (s) { return s.idx === activeSection; })[0];

    $("title").textContent = cur ? cur.title : (CFG.title || "Меню");
    $("subtitle").textContent = cur
      ? cur.dishes.length + " " + plural(cur.dishes.length, "блюдо", "блюда", "блюд")
      : (CFG.subtitle || "");

    if (!MENU.length) {
      $("menu").innerHTML = '<p class="empty glass menu-empty">Меню пока пустое — проверь папку dishes/ и список в dishes/list.js</p>';
      buildNav();
      return;
    }
    var i = 0;
    $("menu").innerHTML = (cur ? [cur] : secs).map(function (s) {
      return (s.title && !cur ? '<h2 class="menu-section enter" style="--i:' + i + '">' + esc(s.title) + "</h2>" : "") +
        s.dishes.map(function (d) { return cardHTML(d, i++); }).join("");
    }).join("");
    buildNav();
    updateBadges();
  }

  function setSection(idx) {
    if (idx === activeSection) return;
    activeSection = idx;
    buildMenu();
    // если уже пролистали вниз — возвращаемся к началу списка
    // (отступ под липкими полосами задаёт scroll-margin-top в styles.css)
    var head = $("pageHead");
    var margin = parseFloat(getComputedStyle(head).scrollMarginTop) || 0;
    if (head.getBoundingClientRect().top < margin) {
      head.scrollIntoView({ block: "start", behavior: reducedMotion ? "auto" : "smooth" });
    }
  }

  function cardHTML(d, i) {
    var custom = d.groups.length;
    return (
      '<button type="button" class="card enter" style="--i:' + i + '" data-dish="' + esc(d.id) + '">' +
        '<span class="card-incart" hidden></span>' +
        mediaHTML(d, "card-media") +
        '<span class="card-body">' +
          '<span class="card-title">' + esc(d.name) + "</span>" +
          (d.desc ? '<span class="card-desc">' + esc(d.desc) + "</span>" : "") +
          (custom ? '<span class="badge">✨ собери сама</span>' : '<span class="badge plain">готовое</span>') +
        "</span>" +
      "</button>"
    );
  }

  function updateBadges() {
    var c = counts();
    $("menu").querySelectorAll("[data-dish]").forEach(function (card) {
      var d = findDish(card.getAttribute("data-dish"));
      var n = c[d.id] || 0;
      var badge = card.querySelector(".card-incart");
      var prev = badge.textContent;
      badge.hidden = !n;
      badge.textContent = n ? String(n) : "";
      card.setAttribute("aria-label", d.name + (n ? ", в корзине " + n : ""));
      if (n && prev !== String(n)) replay(badge, "pop");
    });
  }

  $("menu").addEventListener("click", function (e) {
    var card = e.target.closest("[data-dish]");
    if (card) openBuilder(card.getAttribute("data-dish"));
  });
  $("menu").addEventListener("animationend", function (e) {
    if (e.target.classList.contains("enter")) e.target.classList.remove("enter");
  });
  $("sideNav").addEventListener("click", function (e) {
    var sec = e.target.closest("[data-sec]");
    if (sec) {
      setSection(+sec.getAttribute("data-sec"));
      // фокус остаётся на той же кнопке после перерисовки
      var again = $("sideNav").querySelector('[data-sec="' + sec.getAttribute("data-sec") + '"]');
      if (again) again.focus({ preventScroll: true });
      return;
    }
    var link = e.target.closest("[data-dish-link]");
    if (link) openBuilder(link.getAttribute("data-dish-link"));
  });

  // ============================================================
  //  МОДАЛКИ
  // ============================================================
  var BACKGROUND = ["header", "aside", "main", "footer", "#cartFab"];
  function setBackgroundInert(on) {
    BACKGROUND.forEach(function (sel) {
      var el = document.querySelector(sel);
      if (!el) return;
      if (on) { el.setAttribute("inert", ""); el.setAttribute("aria-hidden", "true"); }
      else { el.removeAttribute("inert"); el.removeAttribute("aria-hidden"); }
    });
  }
  function isOpen(el) { return !el.hidden && !el.classList.contains("closing"); }

  var lastFocus = null;
  var lastFocusDish = null;
  function openOverlay(el) {
    clearTimeout(el._closeTimer);
    el.classList.remove("closing");
    el.removeAttribute("inert");
    lastFocus = document.activeElement;
    lastFocusDish = lastFocus && lastFocus.getAttribute ? lastFocus.getAttribute("data-dish") : null;
    el.hidden = false;
    document.body.classList.add("locked");
    setBackgroundInert(true);
    var first = el.querySelector(".close");
    if (first) first.focus({ preventScroll: true });
  }
  function closeOverlay(el) {
    if (!isOpen(el)) return;
    el.classList.add("closing");
    el.setAttribute("inert", "");   // пока лист уезжает, в него нельзя попасть Tab'ом
    // фон оживает только когда лист исчез — иначе двойной тап «провалится» сквозь него
    el._closeTimer = setTimeout(function () {
      el.hidden = true;
      el.classList.remove("closing");
      el.removeAttribute("inert");
      if (isOpen($("builderOverlay")) || isOpen($("cartOverlay"))) return;
      document.body.classList.remove("locked");
      setBackgroundInert(false);
      var target = lastFocus;
      if ((!target || !document.body.contains(target)) && lastFocusDish) {
        target = document.querySelector('[data-dish="' + cssEsc(lastFocusDish) + '"]');
      }
      if (target && target.focus && document.body.contains(target)) target.focus({ preventScroll: true });
    }, reducedMotion ? 0 : 230);
  }
  document.querySelectorAll(".overlay").forEach(function (ov) {
    // закрываем по фону, только если и нажали, и отпустили на фоне
    var downOnBackdrop = false;
    ov.addEventListener("pointerdown", function (e) { downOnBackdrop = e.target === ov; });
    ov.addEventListener("click", function (e) {
      if ((e.target === ov && downOnBackdrop) || e.target.closest("[data-close]")) closeOverlay(ov);
    });
  });
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    if (isOpen($("builderOverlay"))) closeOverlay($("builderOverlay"));
    else if (isOpen($("cartOverlay"))) closeOverlay($("cartOverlay"));
  });

  // ============================================================
  //  КОНСТРУКТОР
  // ============================================================
  var current = null;
  var builderQty = 1;

  function openBuilder(dishId) {
    var d = findDish(dishId);
    if (!d) return;
    current = d;
    builderQty = 1;
    $("builderQty").textContent = "1";
    $("builderMedia").innerHTML = mediaHTML(d, "hero-media");
    $("builderTitle").textContent = d.name;
    $("builderDesc").textContent = d.desc;
    $("builderNote").value = "";
    $("builderError").textContent = "";

    $("builderGroups").innerHTML = d.groups.map(function (g) {
      var inputType = g.type === "many" ? "checkbox" : "radio";
      var name = "g-" + g.id;
      var hint = (g.required ? '<span class="req">' + (g.type === "many" ? "хотя бы одно" : "обязательно") + "</span>" : "") +
        (g.hint ? '<span class="hint">' + esc(g.hint) + "</span>" : "");
      return (
        '<fieldset class="group" data-group="' + esc(g.id) + '">' +
          '<legend class="group-title">' + esc(g.title) + hint + "</legend>" +
          '<div class="chips">' +
          g.options.map(function (opt, i) {
            var on = g.default.indexOf(opt) !== -1;
            return (
              '<label class="chip" style="--j:' + i + '"><input type="' + inputType + '" name="' + esc(name) + '" value="' + esc(opt) + '"' +
              (on ? ' checked data-was="1"' : "") + "><span>" + esc(opt) + "</span></label>"
            );
          }).join("") +
          "</div></fieldset>"
      );
    }).join("");

    openOverlay($("builderOverlay"));
    $("builderForm").scrollTop = 0;
  }

  $("builderForm").addEventListener("click", function (e) {
    var b = e.target.closest("[data-qty]");
    if (!b) return;
    builderQty = Math.max(1, Math.min(MAX_QTY, builderQty + Number(b.getAttribute("data-qty"))));
    $("builderQty").textContent = String(builderQty);
    replay($("builderQty"), "pop");
  });

  // Радио можно снять повторным нажатием, если группа необязательная
  $("builderGroups").addEventListener("click", function (e) {
    var chip = e.target.closest(".chip");
    var input = chip && chip.querySelector("input");
    if (!input || input.type !== "radio" || e.target !== input) return;
    var g = current && current.groups.filter(function (x) { return "g-" + x.id === input.name; })[0];
    if (g && !g.required && input.dataset.was === "1") { input.checked = false; }
    $("builderGroups").querySelectorAll('input[name="' + cssEsc(input.name) + '"]').forEach(function (r) {
      r.dataset.was = r.checked ? "1" : "";
    });
  });

  $("builderForm").addEventListener("submit", function (e) {
    e.preventDefault();
    if (!current) return;
    var options = [];
    for (var i = 0; i < current.groups.length; i++) {
      var g = current.groups[i];
      var picked = Array.prototype.map.call(
        $("builderGroups").querySelectorAll('input[name="' + cssEsc("g-" + g.id) + '"]:checked'),
        function (inp) { return inp.value; }
      );
      if (g.required && !picked.length) {
        $("builderError").textContent = "Выбери: " + g.title.toLowerCase() + " 🙏";
        var fs = $("builderGroups").querySelector('[data-group="' + cssEsc(g.id) + '"]');
        if (fs) { fs.scrollIntoView({ behavior: "smooth", block: "center" }); replay(fs, "shake"); }
        return;
      }
      if (picked.length) options.push({ title: g.title, values: picked });
    }
    var from = $("builderMedia").getBoundingClientRect();
    var dish = current;
    addToCart(dish, options, $("builderNote").value.trim(), builderQty);
    closeOverlay($("builderOverlay"));
    flyToCart(dish, from);
    toast(dish.emoji + " " + dish.name + " — в корзине!");
  });

  // ============================================================
  //  КОРЗИНА
  // ============================================================
  function addToCart(dish, options, note, qty) {
    var key = itemKey(dish.id, options, note);
    var same = cart.filter(function (it) { return it.key === key; })[0];
    if (same) same.qty = Math.min(MAX_QTY, same.qty + qty);
    else cart.push({ key: key, uid: newUid(), dishId: dish.id, options: options, note: note, qty: qty });
    persist();
  }

  // Позиции блюд, которые есть в списке, но сейчас не загрузились (плохая сеть,
  // ошибка в dish.js): не показываем, но и не стираем из сохранённой корзины.
  var heldItems = [];

  function saveCart() {
    if (!ready) return;
    save(STORE_KEY, cart.concat(heldItems));
  }

  function persist() {
    if (!ready) return;
    saveCart();
    updateBadges();
    renderCart();
  }

  function totalCount() {
    return cart.reduce(function (s, it) { return s + it.qty; }, 0);
  }

  function plural(n, one, few, many) {
    var m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
    return many;
  }

  var lastCount = null;
  function refreshCartMeta() {
    var n = totalCount();
    $("cartCount").textContent = String(n);
    if (lastCount !== null && n !== lastCount) replay($("cartCount"), "pop");
    lastCount = n;
    $("cartFab").classList.toggle("has-items", n > 0);
    $("cartSummary").textContent = n ? n + " " + plural(n, "блюдо", "блюда", "блюд") : "";
    $("cartEmpty").hidden = cart.length > 0;
    $("cartActions").hidden = cart.length === 0;
  }

  function renderCart() {
    refreshCartMeta();
    $("cartList").innerHTML = cart.map(function (it) {
      var d = findDish(it.dishId);
      var opts = it.options.map(function (o) {
        return "<li><b>" + esc(o.title) + ":</b> " + esc(o.values.join(", ")) + "</li>";
      });
      if (it.note) opts.push("<li><b>Пожелание:</b> " + esc(it.note) + "</li>");
      return (
        '<li class="cart-item" data-uid="' + esc(it.uid) + '">' +
          mediaHTML(d, "thumb") +
          '<span class="ci-name">' + esc(d.name) + "</span>" +
          '<ul class="ci-opts">' + opts.join("") + "</ul>" +
          '<div class="ci-controls">' +
            '<div class="qty small"><button type="button" class="qty-btn" data-cqty="-1" aria-label="Меньше">−</button>' +
            '<span class="ci-qty">' + it.qty + "</span>" +
            '<button type="button" class="qty-btn" data-cqty="1" aria-label="Больше">+</button></div>' +
            '<button type="button" class="ci-remove" data-remove>Убрать</button>' +
          "</div>" +
        "</li>"
      );
    }).join("");
  }

  // Удаляем из данных сразу (чтобы в отчёт не попало), а строку — после анимации
  function removeItem(uid, li) {
    cart = cart.filter(function (it) { return it.uid !== uid; });
    saveCart();
    updateBadges();
    refreshCartMeta();
    if (li) li.classList.add("removing");
    var next = null;
    $("cartList").querySelectorAll(".cart-item:not(.removing) .qty-btn").forEach(function (b) { if (!next) next = b; });
    if (isOpen($("cartOverlay"))) {
      (next || $("cartOverlay").querySelector(".close")).focus({ preventScroll: true });
    }
    setTimeout(function () { if (li && li.parentNode) li.parentNode.removeChild(li); }, reducedMotion || !li ? 0 : 260);
  }

  $("cartList").addEventListener("click", function (e) {
    var li = e.target.closest("[data-uid]");
    if (!li || li.classList.contains("removing")) return;
    var uid = li.getAttribute("data-uid");
    var item = cart.filter(function (it) { return it.uid === uid; })[0];
    if (!item) return;
    var q = e.target.closest("[data-cqty]");
    if (q) {
      var dir = q.getAttribute("data-cqty");
      if (item.qty + Number(dir) <= 0) return removeItem(uid, li);
      item.qty = Math.min(MAX_QTY, item.qty + Number(dir));
      // меняем только цифру, без перерисовки всей корзины
      saveCart();
      updateBadges();
      refreshCartMeta();
      var qEl = li.querySelector(".ci-qty");
      qEl.textContent = String(item.qty);
      replay(qEl, "pop");
    } else if (e.target.closest("[data-remove]")) {
      removeItem(uid, li);
    }
  });

  $("cartFab").addEventListener("click", function () {
    renderCart();
    openOverlay($("cartOverlay"));
    $("cartOverlay").querySelector(".sheet-body").scrollTop = 0;
  });

  $("orderComment").value = load(COMMENT_KEY, "") || "";
  $("orderComment").addEventListener("input", function () { save(COMMENT_KEY, this.value); });

  // Подтверждение вторым нажатием (confirm() не работает в части встроенных браузеров)
  var clearArmed = null;
  $("clearBtn").addEventListener("click", function () {
    var btn = this;
    if (!cart.length) return;
    if (!clearArmed) {
      btn.textContent = "Точно очистить?";
      replay(btn, "shake");
      clearArmed = setTimeout(function () { clearArmed = null; btn.textContent = "Очистить"; }, 3000);
      return;
    }
    clearTimeout(clearArmed); clearArmed = null;
    btn.textContent = "Очистить";
    cart = [];
    heldItems = [];
    $("orderComment").value = "";
    save(COMMENT_KEY, "");
    persist();
  });

  // ============================================================
  //  ТЕКСТ ОТЧЁТА
  // ============================================================
  function buildReport() {
    var now = new Date();
    var pad = function (x) { return (x < 10 ? "0" : "") + x; };
    var stamp = pad(now.getDate()) + "." + pad(now.getMonth() + 1) + "." + now.getFullYear() +
      ", " + pad(now.getHours()) + ":" + pad(now.getMinutes());

    var lines = ["🧺 Новый заказ", stamp, ""];
    cart.forEach(function (it, i) {
      var d = findDish(it.dishId);
      lines.push((i + 1) + ". " + d.emoji + " " + d.name + (it.qty > 1 ? " × " + it.qty : ""));
      it.options.forEach(function (o) {
        lines.push("   • " + o.title + ": " + o.values.join(", "));
      });
      if (it.note) lines.push("   • Пожелание: " + it.note);
      lines.push("");
    });
    var comment = $("orderComment").value.trim();
    if (comment) { lines.push("💬 Комментарий: " + comment); lines.push(""); }
    var n = totalCount();
    lines.push("Всего: " + n + " " + plural(n, "блюдо", "блюда", "блюд") + " 💗");
    return lines.join("\n");
  }

  // ---------- Копирование ----------
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacyCopy(text); });
    }
    return Promise.resolve(legacyCopy(text));
  }
  function legacyCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed"; ta.style.opacity = "0"; ta.style.top = "0";
    document.body.appendChild(ta);
    var prevFocus = document.activeElement;
    ta.select();
    try { ta.setSelectionRange(0, text.length); } catch (e) { /* ничего */ }
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    if (prevFocus && prevFocus.focus) prevFocus.focus({ preventScroll: true });
    return ok;
  }

  $("copyBtn").addEventListener("click", function () {
    copyText(buildReport()).then(function (ok) {
      toast(ok ? "Текст заказа скопирован 📋" : "Не получилось скопировать 😿");
    });
  });

  // ============================================================
  //  ОТПРАВКА В TELEGRAM
  // ============================================================
  function cleanUsername(u) {
    return String(u || "").trim().replace(/^https?:\/\/t\.me\//, "").replace(/^@/, "");
  }

  // Делим длинный текст на куски не больше лимита Telegram, по строкам
  function splitText(text, limit) {
    var parts = [], cur = "";
    text.split("\n").forEach(function (line) {
      while (line.length > limit) { if (cur) { parts.push(cur); cur = ""; } parts.push(line.slice(0, limit)); line = line.slice(limit); }
      var next = cur ? cur + "\n" + line : line;
      if (next.length > limit) { parts.push(cur); cur = line; } else cur = next;
    });
    if (cur) parts.push(cur);
    return parts;
  }

  function sendOne(text) {
    var body = new URLSearchParams();
    body.set("chat_id", String(TG.chatId).trim());
    body.set("text", text);
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 12000) : null;
    return fetch("https://api.telegram.org/bot" + String(TG.botToken).trim() + "/sendMessage", {
      method: "POST",
      body: body,
      signal: ctrl ? ctrl.signal : undefined,
    }).then(function (r) { return r.json(); }).then(function (data) {
      clearTimeout(timer);
      if (!data || !data.ok) throw new Error((data && data.description) || "Telegram error");
      return true;
    }, function (err) { clearTimeout(timer); throw err; });
  }

  function sendViaBot(text) {
    return splitText(text, TG_TEXT_LIMIT).reduce(function (p, part) {
      return p.then(function () { return sendOne(part); });
    }, Promise.resolve());
  }

  function openLink(url) {
    // без "noopener" в параметрах: с ним window.open всегда возвращает null
    var w = null;
    try { w = window.open(url, "_blank"); } catch (e) { w = null; }
    if (w) { try { w.opener = null; } catch (e) { /* ничего */ } }
    else window.location.href = url;
  }

  function sendViaLink(text) {
    var user = cleanUsername(TG.username);
    var encoded = encodeURIComponent(text);
    // синхронное копирование надёжнее, пока окно Telegram не забрало фокус
    if (!legacyCopy(text)) copyText(text);
    if (user && encoded.length <= URL_LIMIT) {
      openLink("https://t.me/" + encodeURIComponent(user) + "?text=" + encoded);
      toast("Открываю Telegram — останется нажать «Отправить» 💌", 3500);
    } else if (user) {
      openLink("https://t.me/" + encodeURIComponent(user));
      toast("Заказ большой — он скопирован, просто вставь его в чат 📋", 4500);
    } else {
      // username не настроен — открываем «Поделиться», там можно выбрать чат
      openLink("https://t.me/share/url?url=" + encoded);
      toast("Выбери чат в Telegram (текст ещё и скопирован) 📋", 4500);
    }
  }

  var botFailed = false;
  $("sendBtn").addEventListener("click", function () {
    if (!cart.length) return;
    var text = buildReport();
    var btn = this;
    var r = btn.getBoundingClientRect();

    if (TG.botToken && TG.chatId && !botFailed) {
      btn.disabled = true;
      btn.classList.add("sending");
      sendViaBot(text).then(function () {
        toast("Заказ отправлен! Скоро будет вкусно 💗", 4000);
        celebrate(r.left + r.width / 2, r.top + r.height / 2);
        cart = [];
        $("orderComment").value = "";
        save(COMMENT_KEY, "");
        persist();
        closeOverlay($("cartOverlay"));
      }).catch(function () {
        // окно здесь уже открыть нельзя (нажатие «закончилось») —
        // переключаемся на ссылку, следующее нажатие откроет Telegram
        botFailed = true;
        toast("Бот не ответил 😿 Нажми ещё раз — откроется Telegram", 4500);
      }).then(function () { btn.disabled = false; btn.classList.remove("sending"); });
    } else {
      celebrate(r.left + r.width / 2, r.top + r.height / 2);
      sendViaLink(text);
    }
  });

  // ============================================================
  //  АНИМАЦИИ
  // ============================================================
  // Перезапуск CSS-анимации на элементе
  function replay(el, cls) {
    if (!el || reducedMotion) return;
    el.classList.remove(cls);
    void el.offsetWidth;
    el.classList.add(cls);
    el.addEventListener("animationend", function h() {
      el.classList.remove(cls);
      el.removeEventListener("animationend", h);
    });
  }

  // Картинка блюда «прыгает» в корзину
  function flyToCart(dish, from) {
    var fab = $("cartFab");
    if (reducedMotion || !from || !from.width || !fab.animate) { replay(fab, "bump"); return; }
    var to = fab.querySelector(".fab-icon").getBoundingClientRect();
    var size = Math.min(from.width, from.height, 120);
    var ghost = document.createElement("div");
    ghost.className = "fly-ghost";
    ghost.innerHTML = mediaHTML(dish, "ghost-media");
    ghost.style.width = ghost.style.height = size + "px";
    ghost.style.left = (from.left + from.width / 2 - size / 2) + "px";
    ghost.style.top = (from.top + from.height / 2 - size / 2) + "px";
    document.body.appendChild(ghost);
    var dx = to.left + to.width / 2 - (from.left + from.width / 2);
    var dy = to.top + to.height / 2 - (from.top + from.height / 2);
    var anim = ghost.animate([
      { transform: "translate(0,0) scale(1) rotate(0deg)", opacity: 1 },
      { transform: "translate(" + dx * 0.5 + "px," + (dy * 0.5 - 120) + "px) scale(.7) rotate(-12deg)", opacity: 1, offset: 0.55 },
      { transform: "translate(" + dx + "px," + dy + "px) scale(.12) rotate(10deg)", opacity: 0.6 },
    ], { duration: 750, easing: "cubic-bezier(.45,.05,.4,1)" });
    anim.onfinish = function () {
      ghost.remove();
      replay(fab, "bump");
      burst(to.left + to.width / 2, to.top + to.height / 2, 10, ["💗", "✨", "🌸"]);
    };
  }

  // Россыпь сердечек и искр из точки
  function burst(x, y, n, chars) {
    if (reducedMotion || !document.body.animate) return;
    for (var i = 0; i < n; i++) {
      var s = document.createElement("span");
      s.className = "spark";
      s.textContent = chars[i % chars.length];
      s.style.left = x + "px";
      s.style.top = y + "px";
      document.body.appendChild(s);
      var ang = (Math.PI * 2 * i) / n + Math.random() * 0.6;
      var dist = 40 + Math.random() * 50;
      var a = s.animate([
        { transform: "translate(-50%,-50%) scale(.3)", opacity: 1 },
        { transform: "translate(calc(-50% + " + Math.cos(ang) * dist + "px), calc(-50% + " + (Math.sin(ang) * dist - 20) + "px)) scale(1) rotate(" + (Math.random() * 60 - 30) + "deg)", opacity: 0 },
      ], { duration: 650 + Math.random() * 300, easing: "cubic-bezier(.2,.8,.3,1)" });
      a.onfinish = (function (el) { return function () { el.remove(); }; })(s);
    }
  }

  // Праздничный дождь при отправке
  function celebrate(x, y) {
    if (reducedMotion || !document.body.animate) return;
    burst(x, y, 16, ["💗", "✨", "🍓", "🌸", "💖"]);
    var chars = ["💗", "🌸", "✨", "🍓", "💖", "🧁"];
    var W = window.innerWidth, H = window.innerHeight;
    for (var i = 0; i < 26; i++) {
      var s = document.createElement("span");
      s.className = "spark rain";
      s.textContent = chars[i % chars.length];
      s.style.left = Math.random() * W + "px";
      s.style.top = "-30px";
      document.body.appendChild(s);
      var a = s.animate([
        { transform: "translateY(0) rotate(0deg)", opacity: 1 },
        { transform: "translate(" + (Math.random() * 80 - 40) + "px," + (H + 60) + "px) rotate(" + (Math.random() * 360 - 180) + "deg)", opacity: 0.9 },
      ], { duration: 1600 + Math.random() * 1200, delay: Math.random() * 500, easing: "cubic-bezier(.3,.1,.6,1)" });
      a.onfinish = (function (el) { return function () { el.remove(); }; })(s);
    }
  }

  var toastTimer = null;
  function toast(msg, ms) {
    var t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove("show"); }, ms || 2600);
  }

  // для отладки в консоли
  window.__buildReport = buildReport;

  // ============================================================
  //  СТАРТ: сначала грузим все блюда, потом поднимаем корзину
  //  (иначе сохранённая корзина «потеряла» бы ещё не загруженные блюда)
  // ============================================================
  renderCart();
  loadDishes().then(function () {
    var stored = load(STORE_KEY, []);
    stored = Array.isArray(stored) ? stored : [];
    cart = stored.map(sanitizeItem).filter(Boolean);
    // блюдо есть в списке, но не загрузилось — бережём его позиции до следующего раза
    heldItems = stored.filter(function (it) {
      return it && typeof it === "object" && listedFolders[it.dishId] && !findDish(it.dishId);
    });
    ready = true;
    $("menu").removeAttribute("aria-busy");
    buildMenu();
    lastCount = null;
    renderCart();
    lastCount = totalCount();
  });
})();
