/*
 * 정적 배포용 API 어댑터.
 * manifest.json.gz와 app.js.gz를 먼저 풀고, 기존 app.js의 /api/* 호출을 gzip JSON 파일로 연결한다.
 * 원본 Rust 서버가 없어도 기존 화면의 지도·순위·상세·추이선이 동작한다.
 */
(() => {
  'use strict';

  const nativeFetch = window.fetch.bind(window);
  const DB_NAME = 'apt_static_cache_v1';
  const STORE = 'chunks';
  let manifestPromise;
  let corePromise;
  let coreDataPromise;
  let idbPromise;
  const codeChunk = new Map();
  const sparkChunk = new Map();
  const codeRegion = new Map();
  const fileMeta = new Map();

  const localPath = (url) => {
    const u = new URL(url, document.baseURI);
    return u.pathname.replace(/\\/g, '/');
  };

  function openDb() {
    if (!idbPromise) {
      idbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(STORE)) {
            req.result.createObjectStore(STORE, { keyPath: 'key' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('브라우저 캐시를 열지 못했습니다'));
      });
    }
    return idbPromise;
  }

  async function cacheGet(key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async function cachePut(record) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('브라우저 캐시 저장 실패'));
    });
  }

  async function clearOldVersions(current) {
    try {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          if (!String(cursor.key).startsWith(`${current}:`)) cursor.delete();
          cursor.continue();
        };
        tx.oncomplete = resolve;
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    } catch (e) {
      console.warn('이전 정적 캐시 정리 생략:', e);
    }
  }

  function fnv1a64(bytes) {
    let h = 0xcbf29ce484222325n;
    for (const b of bytes) {
      h ^= BigInt(b);
      h = BigInt.asUintN(64, h * 0x100000001b3n);
    }
    return h.toString(16).padStart(16, '0');
  }

  async function gunzipBytes(compressed, label) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('브라우저가 gzip 압축 해제를 지원하지 않습니다. 최신 Chrome, Edge 또는 Firefox를 사용하세요.');
    }
    try {
      const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (error) {
      throw new Error(`${label} gzip 압축 해제 실패: ${error.message}`);
    }
  }

  async function loadManifest() {
    if (!manifestPromise) {
      manifestPromise = (async () => {
        // 새 정적 배포본은 manifest.json.gz를 사용한다. 이전 배포본과의 호환을 위해
        // gzip 파일이 없을 때만 기존 manifest.json을 읽는다.
        const compressedUrl = new URL('./manifest.json.gz', document.baseURI);
        const compressedResponse = await nativeFetch(compressedUrl, { cache: 'no-store' });
        let manifest;
        if (compressedResponse.ok) {
          const bytes = new Uint8Array(await compressedResponse.arrayBuffer());
          const raw = await gunzipBytes(bytes, 'manifest.json.gz');
          manifest = JSON.parse(new TextDecoder('utf-8').decode(raw));
        } else {
          const response = await nativeFetch(new URL('./manifest.json', document.baseURI), { cache: 'no-store' });
          if (!response.ok) throw new Error(`manifest.json.gz / manifest.json 읽기 실패: ${compressedResponse.status}`);
          manifest = await response.json();
        }
        if (!manifest.version || !Array.isArray(manifest.files)) {
          throw new Error('manifest 파일 형식이 올바르지 않습니다');
        }
        for (const item of manifest.files) fileMeta.set(item.path, item);
        for (const [code, stem] of Object.entries(manifest.complex_chunks || {})) codeChunk.set(code, stem);
        for (const [code, stem] of Object.entries(manifest.spark_chunks || {})) sparkChunk.set(code, stem);
        await clearOldVersions(manifest.version);
        return manifest;
      })();
    }
    return manifestPromise;
  }

  async function loadCompressedApp(manifest) {
    const path = 'app.js.gz';
    const meta = fileMeta.get(path);
    if (!meta) {
      // 구버전 정적 폴더와 호환: manifest에 app.js.gz가 없으면 기존 app.js를 직접 실행한다.
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = new URL('./app.js', document.baseURI).href;
        script.async = false;
        script.onload = resolve;
        script.onerror = () => reject(new Error('구버전 app.js를 불러오지 못했습니다.'));
        document.head.appendChild(script);
      });
      return;
    }
    const url = new URL(`./${path}`, document.baseURI);
    url.searchParams.set('v', manifest.version);
    const response = await nativeFetch(url, { cache: 'force-cache' });
    if (!response.ok) throw new Error(`app.js.gz 다운로드 실패: ${response.status}`);
    const compressed = new Uint8Array(await response.arrayBuffer());
    if (meta.checksum_fnv1a64 && fnv1a64(compressed) !== meta.checksum_fnv1a64) {
      throw new Error('app.js.gz 체크섬이 일치하지 않습니다. 배포 파일을 다시 생성해 주세요.');
    }
    const decoded = await gunzipBytes(compressed, 'app.js.gz');
    const blobUrl = URL.createObjectURL(new Blob([decoded], { type: 'text/javascript; charset=utf-8' }));
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = blobUrl;
      script.async = false;
      script.onload = () => { URL.revokeObjectURL(blobUrl); resolve(); };
      script.onerror = () => {
        URL.revokeObjectURL(blobUrl);
        reject(new Error('압축 해제된 app.js 실행에 실패했습니다. 정적 호스팅의 CSP 설정을 확인하세요.'));
      };
      document.head.appendChild(script);
    });
  }

  async function loadGzipJson(relativePath) {
    const manifest = await loadManifest();
    const cacheKey = `${manifest.version}:${relativePath}`;
    const saved = await cacheGet(cacheKey).catch(() => null);
    if (saved && saved.data !== undefined) return saved.data;

    const meta = fileMeta.get(relativePath);
    if (!meta) throw new Error(`manifest에 없는 파일입니다: ${relativePath}`);
    const fileUrl = new URL(relativePath, document.baseURI);
    fileUrl.searchParams.set('v', manifest.version);
    const response = await nativeFetch(fileUrl, { cache: 'force-cache' });
    if (!response.ok) throw new Error(`${relativePath} 다운로드 실패: ${response.status}`);
    const compressed = new Uint8Array(await response.arrayBuffer());
    if (meta.checksum_fnv1a64 && fnv1a64(compressed) !== meta.checksum_fnv1a64) {
      throw new Error(`${relativePath} 체크섬이 일치하지 않습니다. 배포 파일을 다시 생성해 주세요.`);
    }
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('이 브라우저는 gzip 압축 해제를 지원하지 않습니다. 최신 Chrome, Edge, Firefox를 사용하세요.');
    }
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
    const data = await new Response(stream).json();
    await cachePut({ key: cacheKey, version: manifest.version, path: relativePath, data }).catch((e) => {
      console.warn('정적 데이터 캐시 저장 실패:', e);
    });
    return data;
  }

  async function loadCore() {
    if (!corePromise) {
      corePromise = (async () => {
        const core = await loadGzipJson('core.json.gz');
        const groups = [];
        const rows = [];
        const regionalParts = await Promise.all((core.regions || []).map((region) => loadGzipJson(region.path)));
        for (const part of regionalParts) {
          const offset = groups.length;
          groups.push(...(part.groups || []));
          for (const row of (part.rows || [])) {
            const copy = row.slice();
            copy[2] += offset;
            rows.push(copy);
          }
        }
        const merged = { ...core, groups, rows };
        delete merged.regions;
        for (const row of rows) {
          const group = groups[row[2]];
          if (group) codeRegion.set(row[0], group[1]);
        }
        return merged;
      })();
    }
    return corePromise;
  }

  async function responseJson(value, status = 200) {
    return new Response(JSON.stringify(value), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  async function apiFetch(url) {
    const path = localPath(url);
    const base = new URL('.', document.baseURI).pathname.replace(/\/$/, '');
    const apiPath = path.startsWith(`${base}/`) ? path.slice(base.length) : path;

    if (apiPath === '/api/version') {
      const manifest = await loadManifest();
      return responseJson({ version: manifest.version });
    }
    if (apiPath === '/api/data') return responseJson(await loadCore());
    if (apiPath === '/api/ranks') return responseJson(await loadGzipJson('ranks.json.gz'));

    const detailMatch = apiPath.match(/^\/api\/complex\/([^/]+)$/);
    if (detailMatch) {
      const code = decodeURIComponent(detailMatch[1]);
      const stem = codeChunk.get(code);
      if (!stem) return responseJson({ error: '정적 데이터에 없는 단지입니다' }, 404);
      const detail = await loadGzipJson(`detail/${stem}.json.gz`);
      return detail[code] ? responseJson(detail[code]) : responseJson({ error: '단지 상세 데이터가 없습니다' }, 404);
    }

    const sparkMatch = apiPath.match(/^\/api\/spark\/(\d+)\/(.+)$/);
    if (sparkMatch) {
      const kind = Number(sparkMatch[1]);
      if (![0, 1, 2].includes(kind)) return responseJson({ error: '잘못된 추이 종류입니다' }, 400);
      const codes = sparkMatch[2].split(',').map(decodeURIComponent).slice(0, 20);
      const manifest = await loadManifest();
      const bundledSparkLayout = Object.keys(manifest.spark_chunks || {}).length > 0;
      const byChunk = new Map();
      for (const code of codes) {
        // 신규 포맷은 spark 전용 10개 묶음, 구버전은 detail 묶음/종류별 파일을 사용한다.
        const stem = bundledSparkLayout ? sparkChunk.get(code) : codeChunk.get(code);
        if (!stem) continue;
        if (!byChunk.has(stem)) byChunk.set(stem, []);
        byChunk.get(stem).push(code);
      }
      const out = {};
      for (const [stem, wanted] of byChunk) {
        const path = bundledSparkLayout
          ? `spark/${stem}.json.gz`
          : `spark/${kind}/${stem}.json.gz`;
        const part = await loadGzipJson(path);
        for (const code of wanted) {
          if (bundledSparkLayout) {
            const allKinds = part[code];
            out[code] = Array.isArray(allKinds) ? (allKinds[kind] ?? null) : null;
          } else {
            out[code] = part[code] ?? null;
          }
        }
      }
      for (const code of codes) if (!(code in out)) out[code] = null;
      return responseJson(out);
    }

    return null;
  }

  // app.js 는 정적 배포에서 #주소를 쓴다
  window.APT_STATIC = true;

  window.fetch = async function (input, init = {}) {
    const rawUrl = input instanceof Request ? input.url : String(input);
    const method = (init.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method === 'GET' && rawUrl.includes('/api/')) {
      const result = await apiFetch(rawUrl);
      if (result) return result;
    }
    return nativeFetch(input, init);
  };

  // 정적 서비스에는 관리자 기능이 없으므로 일반 사용자 화면에서 숨긴다.
  if (location.hash === '#admin') {
    history.replaceState(null, '', `${location.pathname}${location.search}#ranking`);
  }
  const hideAdmin = () => {
    document.querySelectorAll('#nav a[data-view="admin"]').forEach((el) => el.remove());
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hideAdmin, { once: true });
  else hideAdmin();

  loadManifest().then(async (manifest) => {
    console.info(`정적 아파트 데이터 ${manifest.version} 로드 준비 완료`);
    await loadCompressedApp(manifest);
    console.info('압축된 app.js 로드 완료');
  }).catch((error) => {
    console.error('정적 페이지 초기화 실패:', error);
    const message = document.createElement('div');
    message.className = 'notice';
    message.textContent = `정적 페이지를 시작하지 못했습니다: ${error.message}`;
    document.body.prepend(message);
  });
})();
