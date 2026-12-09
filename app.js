import { nubeActiva } from './factura/envio.js?v=20';
import { amountInCents, archiveAttachments, attachmentMessage, describesNamedStudies, pickArchiveFolder, readAttachments } from './cfdi-entrega.js?v=27';
import { firebaseConfig, MODELO, CORREOS_PERMITIDOS, LADA_DEFAULT, RECAPTCHA_KEY } from './config.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js';
import { initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, browserPopupRedirectResolver,
  GoogleAuthProvider, signInWithPopup, signInWithRedirect, reauthenticateWithPopup, onAuthStateChanged, signOut }
  from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, getDoc, setDoc, updateDoc, deleteDoc, onSnapshot, serverTimestamp, writeBatch, runTransaction, deleteField }
  from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js';
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-app-check.js';
import { getAI, getGenerativeModel, GoogleAIBackend } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-ai.js';

// ---------- Firebase
const app = initializeApp(firebaseConfig);
// App Check: Firebase lo exige para dejar pasar las llamadas a Gemini.
if (RECAPTCHA_KEY) {
  try { initializeAppCheck(app, { provider: new ReCaptchaEnterpriseProvider(RECAPTCHA_KEY), isTokenAutoRefreshEnabled: true }); }
  catch (e) { console.error('App Check', e); }
}
// Sesión guardada en el teléfono hasta que cierres sesión.
const auth = initializeAuth(app, {
  persistence: [indexedDBLocalPersistence, browserLocalPersistence],
  popupRedirectResolver: browserPopupRedirectResolver
});
const db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
const ai = getAI(app, { backend: new GoogleAIBackend() });
// Modelo principal + respaldos por si Google está saturado.
const MODELOS = [...new Set([MODELO, 'gemini-3.8-flash', 'gemini-3.5-flash-lite'])];
const modelos = MODELOS.map(m => getGenerativeModel(ai, { model: m, generationConfig: { responseMimeType: 'application/json' } }));

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');

// ---------- Utilidades
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dinero = n => new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN', maximumFractionDigits: 0 }).format(n || 0);
const isoLocal = d => { d = new Date(d); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const hoyISO = () => isoLocal(new Date());
const sumarDias = (iso, n) => { const d = new Date((iso || hoyISO()) + 'T12:00'); d.setDate(d.getDate() + n); return isoLocal(d); };
// Antes de las 5 a.m. cuenta como el día clínico anterior (lo que dictas de madrugada es de la guardia de ayer).
const diaClinicoISO = () => new Date().getHours() < 5 ? sumarDias(hoyISO(), -1) : hoyISO();
const fechaBonita = iso => iso ? new Date(iso + 'T12:00').toLocaleDateString('es-MX', { day: 'numeric', month: 'short' }) : '';
// Color fijo por día de la semana (0 = domingo). Paleta validada para daltonismo sobre fondo oscuro.
const COLOR_DIA = ['#e66767', '#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#9085e9'];
const ABREV_DIA = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
const diaSemana = iso => new Date(iso + 'T12:00').getDay();
const porNombre = (a, b) => (a.nombre || '').localeCompare(b.nombre || '', 'es');
const setEstado = t => { $('#estado').textContent = t; };

function normTel(t) {
  t = String(t || '').trim();
  if (!t) return '';
  const dig = t.replace(/\D/g, '');
  if (t.startsWith('+')) return '+' + dig;
  if (dig.length === 10) return '+' + LADA_DEFAULT + dig;
  return '+' + dig;
}

// ---------- Estado
let uid = null;
const hospitales = new Map();
const contactos = new Map();
let estudios = [];
let estudiosListos = false; // no tomar decisiones hasta que carguen los estudios
const cobros = new Map(); // registros de cada cobro confirmado
const facturas = new Map();
const solicitudes = new Map();
const solicitudesCanceladas = new Map();
let errorSolicitudes = false;
let desuscribir = [];

const col = n => collection(db, 'users', uid, n);
// Escrituras sin await: con la caché local funcionan aunque no haya señal y se suben después.
const crear = (n, data) => { const ref = doc(col(n)); setDoc(ref, data).catch(err); return ref.id; };
const actualizar = (n, id, data) => updateDoc(doc(col(n), id), data).catch(err);
const err = e => { console.error(e); alert('Error al guardar: ' + e.message); };

const cobradorDe = e => contactos.get(e.cobrarAId || hospitales.get(e.hospitalId)?.cobradorId);

// ---------- Sesión
$('#btn-login').onclick = async () => {
  const p = new GoogleAuthProvider();
  try { await signInWithPopup(auth, p); }
  catch (e) {
    if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment'].includes(e.code)) await signInWithRedirect(auth, p);
    else if (e.code !== 'auth/popup-closed-by-user') alert(e.message);
  }
};
$('#btn-salir').onclick = () => signOut(auth);

onAuthStateChanged(auth, user => {
  desuscribir.forEach(f => f());
  desuscribir = [];
  solicitudes.clear();
  solicitudesCanceladas.clear();
  mostrarCarpetaFacturas(null);
  $('#drive-facturas-estado').textContent = '';
  errorSolicitudes = false;
  if (!user) {
    uid = null;
    facturas.clear();
    if (dlgFactura.open) dlgFactura.close();
    document.body.dataset.auth = 'no';
    return;
  }
  if (CORREOS_PERMITIDOS.length && !CORREOS_PERMITIDOS.includes(user.email)) {
    alert('Esta cuenta no está autorizada.');
    signOut(auth);
    return;
  }
  uid = user.uid;
  document.body.dataset.auth = 'si';
  desuscribir.push(onSnapshot(driveSettingsRef(), snapshot => {
    if (uid === user.uid) mostrarCarpetaFacturas(snapshot.data());
  }, () => {
    if (uid === user.uid) $('#drive-facturas-estado').textContent = 'No se pudo consultar la carpeta guardada.';
  }));
  desuscribir.push(
    onSnapshot(col('hospitales'), s => { hospitales.clear(); s.forEach(d => hospitales.set(d.id, { id: d.id, ...d.data() })); render(); }),
    onSnapshot(col('contactos'), s => { contactos.clear(); s.forEach(d => contactos.set(d.id, { id: d.id, ...d.data() })); render(); }),
    onSnapshot(col('estudios'), s => { estudios = s.docs.map(d => ({ id: d.id, ...d.data() })); estudiosListos = true; render(); }),
    onSnapshot(col('cobros'), s => { cobros.clear(); s.forEach(d => cobros.set(d.id, { id: d.id, ...d.data() })); render(); }),
    onSnapshot(col('facturas'), s => {
      facturas.clear();
      s.forEach(d => facturas.set(d.id, { id: d.id, ...d.data() }));
      renderPanel();
    })
  );
  if (nubeActiva) desuscribir.push(onSnapshot(col('solicitudesCanceladas'), snapshot => {
    solicitudesCanceladas.clear();
    snapshot.forEach(item => solicitudesCanceladas.set(item.id, item.data()));
    renderPanel();
  }, () => {
    errorSolicitudes = true;
    renderPanel();
  }));
  if (nubeActiva) desuscribir.push(onSnapshot(collection(db, 'solicitudesFactura'), snapshot => {
    solicitudes.clear();
    snapshot.forEach(d => { if (!d.data().facturaId) solicitudes.set(d.id, d.data()); });
    renderPanel();
  }, () => {
    errorSolicitudes = true;
    renderPanel();
  }));
  ir(location.hash.slice(1) || 'dictar');
  cargarPendiente();
});

// ---------- Navegación
function ir(v) {
  if (!['dictar', 'panel', 'facturas', 'produccion', 'ajustes'].includes(v)) v = 'dictar';
  if (v === 'facturas') $('#filtro').value = 'facturas';
  if (v === 'panel' && $('#filtro').value === 'facturas') $('#filtro').value = 'pendiente';
  const vista = v === 'facturas' ? 'panel' : v;
  document.querySelectorAll('.vista').forEach(s => { s.hidden = s.id !== 'v-' + vista; });
  if (vista === 'panel') renderPanel();
  document.querySelectorAll('[data-ir]').forEach(b => b.classList.toggle('act', b.dataset.ir === v));
  if (location.hash.slice(1) !== v) history.replaceState(null, '', '#' + v);
}
document.querySelectorAll('[data-ir]').forEach(b => { b.onclick = () => ir(b.dataset.ir); });
$('#barra-total').onclick = () => ir('panel');
window.addEventListener('hashchange', () => ir(location.hash.slice(1)));

function render() { renderTotal(); renderPanel(); renderProduccion(); renderAjustes(); }

// ---------- 1. Dictar
let grabadora = null;
const mic = $('#mic');

mic.onclick = async () => {
  if (grabadora?.state === 'recording') { grabadora.stop(); return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { setEstado('No tengo permiso para el micrófono'); return; }
  const tipo = ['audio/webm', 'audio/mp4', 'audio/ogg'].find(t => MediaRecorder.isTypeSupported(t)) || '';
  grabadora = new MediaRecorder(stream, tipo ? { mimeType: tipo } : {});
  const trozos = [];
  grabadora.ondataavailable = e => { if (e.data.size) trozos.push(e.data); };
  grabadora.onstop = () => {
    stream.getTracks().forEach(t => t.stop());
    mic.classList.remove('rec');
    procesar({ audio: new Blob(trozos, { type: grabadora.mimeType || tipo || 'audio/webm' }) });
  };
  grabadora.start(250);
  mic.classList.add('rec');
  setEstado('Grabando… toca para terminar');
};

$('#btn-texto').onclick = () => { const f = $('#form-texto'); f.hidden = !f.hidden; if (!f.hidden) f.texto.focus(); };
// Si hay un dictado atorado, llenarlo a mano lo da por resuelto al guardar.
$('#btn-manual').onclick = () => { abrirTarjeta({ transcripcion: pendiente?.texto || '' }); desdePendiente = !!pendiente; };
$('#form-texto').onsubmit = e => {
  e.preventDefault();
  const t = e.target.texto.value.trim();
  if (t) { procesar({ texto: t }); e.target.texto.value = ''; e.target.hidden = true; }
};

// Gemini no acepta audio/webm (lo que graba Chrome). Convertimos a WAV mono 16 kHz.
async function aWav(blob) {
  const buf = await blob.arrayBuffer();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  let audio;
  try { audio = await ctx.decodeAudioData(buf); } finally { ctx.close?.(); }
  const RATE = 16000;
  const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(audio.duration * RATE)), RATE);
  const src = off.createBufferSource();
  src.buffer = audio;
  src.connect(off.destination);
  src.start();
  const pcm = (await off.startRendering()).getChannelData(0);
  const out = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const txt = (o, s) => [...s].forEach((c, i) => out.setUint8(o + i, c.charCodeAt(0)));
  txt(0, 'RIFF'); out.setUint32(4, 36 + pcm.length * 2, true); txt(8, 'WAVE');
  txt(12, 'fmt '); out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true);
  out.setUint32(24, RATE, true); out.setUint32(28, RATE * 2, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true);
  txt(36, 'data'); out.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    out.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([out], { type: 'audio/wav' });
}

const aBase64 = blob => new Promise((ok, mal) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(',')[1]);
  r.onerror = mal;
  r.readAsDataURL(blob);
});

function construirPrompt(diaRef = diaClinicoISO()) {
  const hs = [...hospitales.values()].filter(h => !h.archivado)
    .map(h => `${h.id} | ${h.nombre} | ${(h.alias || []).join(', ')}`).join('\n') || '(ninguno todavía)';
  const cs = [...contactos.values()].map(c => `${c.id} | ${c.nombre}`).join('\n') || '(ninguno todavía)';
  const frecuentes = [...new Set(estudios.map(e => e.estudio).filter(Boolean))].slice(0, 40).join('; ') || '(ninguno todavía)';
  return `Eres el asistente de un radiólogo en Mexicali, México. Del dictado extrae UN registro de honorarios pendientes de cobrar.
Hoy es ${diaRef} (día clínico; si son menos de las 5 a.m. ya se cuenta como el día anterior). Convierte fechas relativas ("hoy", "ayer", "el lunes", "el 25 de septiembre") a YYYY-MM-DD tomando esa fecha como "hoy". Si no se menciona fecha, usa ${diaRef}.

Hospitales conocidos (id | nombre | otros nombres):
${hs}

Contactos conocidos para cobrar (id | nombre):
${cs}

Estudios que ya ha registrado antes: ${frecuentes}

Aseguradoras conocidas: ${aseguradorasConocidas().join(', ')}

Reglas:
- paciente: el nombre tal como se dijo (completo o parcial), con mayúsculas y acentos correctos.
- estudio: nombre claro del estudio; si se parece a uno ya registrado, usa esa misma forma.
- hospital_id: id del hospital conocido que corresponda, tolerando variaciones o errores de pronunciación. Si se menciona un hospital que no está en la lista, hospital_id = null y su nombre en hospital_nuevo.
- cobrar_a_id: SOLO si se dice explícitamente a quién cobrarle y coincide con un contacto conocido. Si se menciona a alguien que no está en la lista, cobrar_a_id = null y su nombre en cobrar_a_nuevo. Si no se dice a quién cobrar, ambos null.
- monto: número sin símbolos ("mil quinientos" → 1500).
- pago: "aseguradora" si se menciona que lo paga una aseguradora, seguro de gastos médicos o póliza; si no, "particular" (ordinario, efectivo, el paciente, el médico o el hospital pagan directo).
- aseguradora: nombre de la aseguradora si pago = "aseguradora" (usa la forma de la lista si coincide); "" si no.
- nota: el comentario personal para recordar al paciente, breve y fiel a lo dicho; "" si no hay.
- transcripcion: lo que se dijo, textual.

Responde SOLO con este JSON:
{"paciente":string,"estudio":string,"hospital_id":string|null,"hospital_nuevo":string|null,"cobrar_a_id":string|null,"cobrar_a_nuevo":string|null,"monto":number|null,"fecha":"YYYY-MM-DD","pago":"particular"|"aseguradora","aseguradora":string,"nota":string,"transcripcion":string}`;
}

// ---------- Dictado pendiente (no se pierde si Gemini falla)
const CLAVE_PEND = 'cobros-dictado-pendiente';
let pendiente = null; // { b64, texto, diaRef, ts }
function guardarPendiente(p) {
  pendiente = p;
  try { p ? localStorage.setItem(CLAVE_PEND, JSON.stringify(p)) : localStorage.removeItem(CLAVE_PEND); } catch {}
  $('#reintento').hidden = !p;
}
function cargarPendiente() {
  try { const p = JSON.parse(localStorage.getItem(CLAVE_PEND) || 'null'); if (p && (p.b64 || p.texto)) pendiente = p; } catch {}
  if (pendiente) {
    $('#reintento').hidden = false;
    const cuando = new Date(pendiente.ts).toLocaleString('es-MX', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
    setEstado(`Tienes un dictado sin procesar (${cuando}). Toca Reintentar.`);
  }
}

const esperar = ms => new Promise(r => setTimeout(r, ms));
// Errores pasajeros: Google saturado, límite de uso, o se cayó la red.
const esPasajero = e => /high demand|overload|unavailable|exhausted|try again|\b(429|500|502|503|504)\b|network|failed to fetch|timeout/i
  .test(`${e?.message || ''} ${e?.code || ''} ${e?.status || ''}`);

async function procesar({ audio, texto }) {
  setEstado('Preparando…');
  mic.disabled = true;
  try {
    if (!RECAPTCHA_KEY) throw new Error('Falta RECAPTCHA_KEY en config.js (App Check)');
    let b64 = null;
    if (audio) {
      if (audio.size < 1500) throw new Error('No se grabó audio (revisa el permiso del micrófono)');
      b64 = await aBase64(await aWav(audio));
    }
    // Se guarda ANTES de mandarlo: si algo falla (o cierras la app) no tienes que volver a dictar.
    guardarPendiente({ b64, texto: texto || '', diaRef: diaClinicoISO(), ts: Date.now() });
  } catch (e) {
    mic.disabled = false;
    return mostrarError(e, texto);
  }
  await interpretarPendiente();
}

async function interpretarPendiente() {
  const p = pendiente;
  if (!p) return;
  if (!navigator.onLine) { setEstado('Sin conexión. Tu dictado quedó guardado: toca Reintentar cuando tengas señal.'); mic.disabled = false; return; }
  mic.disabled = true;
  $('#reintento').hidden = true;
  const partes = [construirPrompt(p.diaRef)];
  partes.push(p.b64 ? { inlineData: { data: p.b64, mimeType: 'audio/wav' } } : 'Dictado: ' + p.texto);

  let ultimo = null;
  try {
    for (let m = 0; m < modelos.length; m++) {
      for (let intento = 1; intento <= 3; intento++) {
        setEstado(m === 0 && intento === 1 ? 'Interpretando…'
          : `Gemini saturado, reintentando${m ? ' con otro modelo' : ''} (${intento}/3)…`);
        try {
          const r = await modelos[m].generateContent(partes);
          const d = JSON.parse(r.response.text().replace(/^```(json)?|```$/g, '').trim());
          guardarPendiente(null);
          setEstado('Revisa y guarda');
          abrirTarjeta(d);
          return;
        } catch (e) {
          ultimo = e;
          console.warn(MODELOS[m], intento, e);
          if (!esPasajero(e)) throw e;              // error real: no tiene caso reintentar
          if (intento < 3) await esperar(1500 * intento);
        }
      }
    }
    // Todos saturados: el dictado se queda guardado para reintentar.
    setEstado('Gemini sigue saturado. Tu dictado quedó guardado: toca Reintentar en un momento.');
    $('#reintento').hidden = false;
    console.error(ultimo);
  } catch (e) {
    $('#reintento').hidden = false;
    mostrarError(e, p.texto, true);
  } finally {
    mic.disabled = false;
  }
}

function mostrarError(e, texto, sinTarjeta) {
  console.error(e);
  const msg = (e && (e.message || e.code)) || String(e);
  setEstado('Error: ' + msg.slice(0, 220));
  if (sinTarjeta) return;
  abrirTarjeta({ transcripcion: texto || '' });
  $('#transcripcion').textContent = '⚠ No se pudo interpretar: ' + msg.slice(0, 300);
}

$('#btn-reintentar').onclick = () => interpretarPendiente();
$('#btn-descartar').onclick = () => { if (confirm('¿Descartar este dictado?')) { guardarPendiente(null); setEstado('Toca para dictar'); } };

// ---------- Tarjeta de confirmación
const dlg = $('#tarjeta');
const ft = $('#form-tarjeta');
let editando = null;
let transcripcionActual = '';

let desdePendiente = false;
function abrirTarjeta(d, existente) {
  desdePendiente = false;
  editando = existente?.id || null;
  if (existente) {
    d = { paciente: existente.paciente, estudio: existente.estudio, hospital_id: existente.hospitalId,
      cobrar_a_id: existente.cobrarAId, monto: existente.monto, fecha: existente.fecha,
      nota: existente.nota, transcripcion: existente.transcripcion,
      pago: existente.pago, aseguradora: existente.aseguradora };
  }
  d = d || {};
  transcripcionActual = d.transcripcion || '';

  ft.paciente.value = d.paciente || '';
  ft.estudio.value = d.estudio || '';
  ft.monto.value = d.monto ?? '';
  ft.fecha.value = d.fecha || diaClinicoISO();
  mostrarFecha();
  ft.nota.value = d.nota || '';
  ft.aseguradora.value = d.aseguradora || '';
  $('#lista-aseg').innerHTML = aseguradorasConocidas().map(n => `<option value="${esc(n)}">`).join('');
  ponerPago(d.pago === 'aseguradora' || d.aseguradora ? 'aseguradora' : 'particular');
  ft.hospitalNuevo.value = '';
  ft.cobrarNombre.value = '';
  ft.cobrarTel.value = '';

  const hs = [...hospitales.values()].filter(h => !h.archivado || h.id === d.hospital_id).sort(porNombre);
  ft.hospital.innerHTML = '<option value="">— Elige hospital —</option>'
    + hs.map(h => `<option value="${h.id}">${esc(h.nombre)}</option>`).join('')
    + '<option value="__nuevo">+ Nuevo hospital…</option>';
  if (d.hospital_id && hospitales.has(d.hospital_id)) ft.hospital.value = d.hospital_id;
  else if (d.hospital_nuevo) { ft.hospital.value = '__nuevo'; ft.hospitalNuevo.value = d.hospital_nuevo; }
  else ft.hospital.value = '';

  const cs = [...contactos.values()].sort(porNombre);
  ft.cobrar.innerHTML = '<option value="">Cobrador del hospital</option>'
    + cs.map(c => `<option value="${c.id}">${esc(c.nombre)}</option>`).join('')
    + '<option value="__nuevo">+ Nuevo contacto…</option>';
  if (d.cobrar_a_id && contactos.has(d.cobrar_a_id)) ft.cobrar.value = d.cobrar_a_id;
  else if (d.cobrar_a_nuevo) { ft.cobrar.value = '__nuevo'; ft.cobrarNombre.value = d.cobrar_a_nuevo; }
  else ft.cobrar.value = '';

  $('#transcripcion').textContent = transcripcionActual ? `“${transcripcionActual}”` : '';
  $('#tarjeta-titulo').textContent = editando ? 'Editar estudio' : 'Confirma el estudio';
  $('#btn-borrar').hidden = !editando;
  sincronizarTarjeta();
  dlg.showModal();
}

function sincronizarTarjeta() {
  $('#bloque-hosp-nuevo').hidden = ft.hospital.value !== '__nuevo';
  $('#bloque-cobrar-nuevo').hidden = ft.cobrar.value !== '__nuevo';
  const def = contactos.get(hospitales.get(ft.hospital.value)?.cobradorId);
  ft.cobrar.options[0].textContent = def ? `Cobrador del hospital (${def.nombre})` : 'Cobrador del hospital (sin definir)';
}
function mostrarFecha() {
  const v = ft.fecha.value;
  const rel = v === hoyISO() ? 'hoy' : v === sumarDias(hoyISO(), -1) ? 'ayer' : v === sumarDias(hoyISO(), -2) ? 'antier' : '';
  $('#fecha-texto').textContent = v
    ? new Date(v + 'T12:00').toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) + (rel ? ` (${rel})` : '')
    : '';
}
ft.fecha.addEventListener('change', mostrarFecha);
ft.fecha.addEventListener('input', mostrarFecha);
ft.addEventListener('click', e => {
  const b = e.target.closest('button[data-dia], button[data-fecha]');
  if (!b) return;
  if (b.dataset.dia) ft.fecha.value = sumarDias(ft.fecha.value, +b.dataset.dia);
  else ft.fecha.value = sumarDias(hoyISO(), { hoy: 0, ayer: -1, antier: -2 }[b.dataset.fecha]);
  mostrarFecha();
});
function ponerPago(p) {
  ft.pago.value = p;
  document.querySelectorAll('#seg-pago button').forEach(b => b.classList.toggle('on', b.dataset.pago === p));
  $('#bloque-aseg').hidden = p !== 'aseguradora';
}
$('#seg-pago').onclick = e => {
  const b = e.target.closest('button[data-pago]');
  if (!b) return;
  ponerPago(b.dataset.pago);
  if (b.dataset.pago === 'aseguradora') ft.aseguradora.focus();
};
ft.hospital.onchange = sincronizarTarjeta;
ft.cobrar.onchange = sincronizarTarjeta;
$('#btn-cancelar').onclick = () => dlg.close();
$('#btn-borrar').onclick = () => {
  if (estudios.find(e => e.id === editando)?.facturaId) { alert('Este estudio está vinculado a una factura.'); return; }
  if (editando && confirm('¿Borrar este estudio?')) { deleteDoc(doc(col('estudios'), editando)).catch(err); dlg.close(); }
};

ft.onsubmit = e => {
  e.preventDefault();
  let hospitalId = ft.hospital.value;
  if (!hospitalId) { alert('Elige el hospital'); return; }
  const original = estudios.find(e => e.id === editando);
  if (original?.facturaId && original.hospitalId !== hospitalId) {
    alert('El hospital de este estudio está vinculado a una factura.');
    return;
  }
  if (hospitalId === '__nuevo') {
    const nombre = ft.hospitalNuevo.value.trim();
    if (!nombre) { alert('Escribe el nombre del hospital'); return; }
    hospitalId = crear('hospitales', { nombre, alias: [], cobradorId: null, archivado: false, creado: serverTimestamp() });
  }
  let cobrarAId = ft.cobrar.value || null;
  if (cobrarAId === '__nuevo') {
    const nombre = ft.cobrarNombre.value.trim();
    if (!nombre) { alert('Escribe a quién le cobras'); return; }
    cobrarAId = crear('contactos', { nombre, telefono: normTel(ft.cobrarTel.value), creado: serverTimestamp() });
  }
  const datos = {
    paciente: ft.paciente.value.trim(),
    estudio: ft.estudio.value.trim(),
    hospitalId,
    cobrarAId,                       // null = usa el cobrador por defecto del hospital
    monto: Number(ft.monto.value) || 0,
    fecha: ft.fecha.value || diaClinicoISO(),
    nota: ft.nota.value.trim(),
    pago: ft.pago.value === 'aseguradora' ? 'aseguradora' : 'particular',
    aseguradora: ft.pago.value === 'aseguradora' ? ft.aseguradora.value.trim() : ''
  };
  if (datos.pago === 'aseguradora' && !datos.aseguradora) { alert('Escribe el nombre de la aseguradora'); return; }
  if (editando) actualizar('estudios', editando, datos);
  else crear('estudios', { ...datos, transcripcion: transcripcionActual, estatus: 'pendiente', cobradoFecha: null, creado: serverTimestamp() });
  dlg.close();
  if (desdePendiente) { guardarPendiente(null); desdePendiente = false; }
  setEstado('Guardado ✓  Toca para dictar otro');
};

// ---------- Aseguradoras
const ASEGURADORAS_BASE = ['GNP', 'AXA', 'MetLife', 'Seguros Monterrey New York Life', 'Mapfre', 'Allianz', 'BUPA', 'Plan Seguro', 'Banorte', 'Inbursa', 'Atlas', 'Zurich', 'SURA'];
function aseguradorasConocidas() {
  const usadas = estudios.map(e => (e.aseguradora || '').trim()).filter(Boolean);
  const vistas = new Map();
  for (const n of [...usadas, ...ASEGURADORAS_BASE]) {
    const k = n.toLowerCase();
    if (!vistas.has(k)) vistas.set(k, n);
  }
  return [...vistas.values()];
}
const esAseg = e => e.pago === 'aseguradora' || !!e.aseguradora;
const diasDesde = iso => iso ? Math.max(0, Math.round((new Date(hoyISO() + 'T12:00') - new Date(iso + 'T12:00')) / 864e5)) : 0;

// ---------- 2. Panel
function renderTotal() {
  const p = estudios.filter(e => e.estatus === 'pendiente');
  $('#total-monto').textContent = dinero(p.reduce((s, e) => s + (+e.monto || 0), 0));
  $('#total-n').textContent = `${p.length} pendiente${p.length === 1 ? '' : 's'} ›`;
}

const botonLlamar = (tel, nombre) => `<a class="llamar" href="tel:${esc(tel)}" title="Llamar a ${esc(nombre)}">📞</a>`;

const ESTADOS_FACTURA = { solicitada: 'Solicitada', emitida: 'Emitida', enviada: 'Enviada', cancelada: 'Cancelada' };
const ICONOS_FACTURA = { solicitada: '📄', emitida: '🧾', enviada: '✓', cancelada: '–' };

function botonFactura(e) {
  const f = facturas.get(e.facturaId);
  if (e.facturaId && !f) return '<small>🧾 Cargando factura…</small>';
  const estado = f?.estado;
  const etiqueta = estado ? 'Factura ' + ESTADOS_FACTURA[estado].toLowerCase() : 'Registrar solicitud de factura';
  return `<button type="button" class="sec factura-chip ${estado || ''}" data-act="factura-estudio" data-id="${esc(e.id)}" aria-label="${etiqueta}">${ICONOS_FACTURA[estado] || '＋'} ${estado ? ESTADOS_FACTURA[estado] : 'Factura'}</button>`;
}

function itemHTML(e, modo) {
  const factura = botonFactura(e);
  const c = cobradorDe(e);
  const propio = !!e.cobrarAId;
  const dias = diasDesde(e.fecha);
  const limite = esAseg(e) ? 30 : 7;
  const diasTxt = e.estatus === 'pendiente'
    ? `<span class="dias${dias > limite ? ' tarde' : ''}">${dias === 0 ? 'hoy' : dias === 1 ? 'hace 1 día' : `hace ${dias} días`}</span>`
    : '';
  const extra = [
    e.fecha ? `<span class="dia-tag">${ABREV_DIA[diaSemana(e.fecha)]}</span> ${fechaBonita(e.fecha)}` : '',
    diasTxt,
    e.nota ? `<i>${esc(e.nota)}</i>` : '',
    propio && c ? `cobrar a ${esc(c.nombre)}` : '',
    e.estatus === 'cobrado' && e.cobradoFecha ? `cobrado ${fechaBonita(e.cobradoFecha)}` : ''
  ].filter(Boolean).join(' · ');
  if (modo === 'cobro') {
    const on = sesionCobro.sel.includes(e.id);
    return `<div class="item marcable${on ? ' marcado' : ''}" data-marcar="${e.id}"${e.fecha ? ` style="--dia:${COLOR_DIA[diaSemana(e.fecha)]}"` : ''}>
      <div class="caja-check" aria-hidden="true">${on ? '✓' : ''}</div>
      <div class="info"><b>${esc(e.paciente || '—')}${esAseg(e) ? `<span class="chip">🛡 ${esc(e.aseguradora || 'Aseguradora')}</span>` : ''}</b><span>${esc(e.estudio)}</span><small>${extra}</small>${e.facturaId ? factura : ''}</div>
      <div class="acc"><strong>${dinero(e.monto)}</strong></div>
    </div>`;
  }
  if (modo === 'historial' || modo === 'factura') {
    return `<div class="item"${e.fecha ? ` style="--dia:${COLOR_DIA[diaSemana(e.fecha)]}"` : ''}>
      <div class="info"><b>${esc(e.paciente || '—')}${esAseg(e) ? `<span class="chip">🛡 ${esc(e.aseguradora || 'Aseguradora')}</span>` : ''}</b><span>${esc(e.estudio)}</span><small>${e.fecha ? `<span class="dia-tag">${ABREV_DIA[diaSemana(e.fecha)]}</span> ${fechaBonita(e.fecha)}` : ''}</small>${factura}</div>
      <div class="acc"><strong>${dinero(e.monto)}</strong>${modo === 'factura' || e.cobroId ? '' : `<button class="sec" data-act="pendiente" data-id="${e.id}">Deshacer</button>`}</div>
    </div>`;
  }
  return `<div class="item"${e.fecha ? ` style="--dia:${COLOR_DIA[diaSemana(e.fecha)]}"` : ''}>
    <div class="info"><b>${esc(e.paciente || '—')}${esAseg(e) ? `<span class="chip">🛡 ${esc(e.aseguradora || 'Aseguradora')}</span>` : ''}</b><span>${esc(e.estudio)}</span><small>${extra}</small>${factura}</div>
    <div class="acc">
      <strong>${dinero(e.monto)}</strong>
      ${propio && c?.telefono ? botonLlamar(c.telefono, c.nombre) : ''}
      <button class="sec" data-act="editar" data-id="${e.id}">✎</button>
      ${e.estatus === 'pendiente'
        ? `<button data-act="cobrado" data-id="${e.id}">Cobrado</button>`
        : `<button class="sec" data-act="pendiente" data-id="${e.id}">Deshacer</button>`}
    </div>
  </div>`;
}

// ---------- Sesión de cobro (en caja, hospital por hospital)
const CLAVE_SESION = 'cobros-sesion-cobro';
let sesionCobro = null; // { hospitalId, sel: [ids] }
try { sesionCobro = JSON.parse(localStorage.getItem(CLAVE_SESION) || 'null'); } catch {}
function guardarSesion() {
  try { sesionCobro ? localStorage.setItem(CLAVE_SESION, JSON.stringify(sesionCobro)) : localStorage.removeItem(CLAVE_SESION); } catch {}
  document.body.classList.toggle('cobrando', !!sesionCobro);
}
const sumar = arr => arr.reduce((s, e) => s + (+e.monto || 0), 0);
const pendientesDe = hId => estudios.filter(e => e.estatus === 'pendiente' && (e.hospitalId || '_') === hId)
  .sort((a, b) => (a.fecha || '').localeCompare(b.fecha || ''));

function renderBarraCobro() {
  if (!sesionCobro) return;
  const todos = pendientesDe(sesionCobro.hospitalId);
  if (estudiosListos) sesionCobro.sel = sesionCobro.sel.filter(id => todos.some(e => e.id === id));
  const sel = todos.filter(e => sesionCobro.sel.includes(e.id));
  const faltan = todos.filter(e => !sesionCobro.sel.includes(e.id));
  $('#cobro-cuenta').textContent = `${sel.length} de ${todos.length} · ${dinero(sumar(sel))}`;
  $('#cobro-faltan').textContent = faltan.length ? `Faltan ${faltan.length} · ${dinero(sumar(faltan))}` : 'Todos marcados';
  $('#btn-confirmar-cobro').disabled = !sel.length;
}

function renderPanel() {
  document.body.classList.toggle('cobrando', !!sesionCobro);
  const filtro = $('#filtro').value;
  const fp = $('#filtro-pago').value;

  $('#filtro-pago').hidden = filtro === 'facturas';
  if (filtro === 'facturas') return renderFacturas();

  // Modo cobro: solo el hospital que estás cobrando
  if (sesionCobro) {
    const hId = sesionCobro.hospitalId;
    const h = hospitales.get(hId);
    const arr = pendientesDe(hId);
    if (!estudiosListos) { $('#panel').innerHTML = '<p class="vacio">Cargando…</p>'; return; }
    if (!arr.length) { sesionCobro = null; guardarSesion(); return renderPanel(); }
    $('#panel').innerHTML = `<article class="grupo en-cobro">
      <header><div><h3>💵 Cobrando: ${esc(h?.nombre || 'Sin hospital')}</h3>
        <small>Toca cada estudio cuyo recibo ya firmaste</small></div>
        <div class="der"><button class="sec" data-act="cancelar-cobro">Cancelar</button></div></header>
      ${arr.map(e => itemHTML(e, 'cobro')).join('')}
    </article>`;
    renderBarraCobro();
    return;
  }

  // Historial: cada cobro confirmado como una tarjeta
  if (filtro === 'cobrado') return renderHistorial(fp);

  const lista = estudios.filter(e => e.estatus === 'pendiente')
    .filter(e => !fp || (fp === 'aseguradora') === esAseg(e))
    .sort((a, b) => (a.fecha || '').localeCompare(b.fecha || ''));
  const grupos = new Map();
  for (const e of lista) {
    const k = e.hospitalId || '_';
    if (!grupos.has(k)) grupos.set(k, []);
    grupos.get(k).push(e);
  }
  const orden = [...grupos].map(([k, arr]) => ({ k, arr, total: sumar(arr) })).sort((a, b) => b.total - a.total);

  $('#panel').innerHTML = orden.length ? orden.map(({ k, arr, total }) => {
    const h = hospitales.get(k);
    const def = contactos.get(h?.cobradorId);
    const as = sumar(arr.filter(esAseg));
    return `<article class="grupo">
      <header>
        <div><h3>${esc(h?.nombre || 'Sin hospital')}</h3>
          <small>${arr.length} estudio${arr.length > 1 ? 's' : ''}${def ? ' · cobra ' + esc(def.nombre) : ''}</small></div>
        <div class="der"><div style="text-align:right"><strong>${dinero(total)}</strong>${as && as !== total ? `<span class="sub-pago">${dinero(total - as)} part. · ${dinero(as)} aseg.</span>` : ''}</div>${def?.telefono ? botonLlamar(def.telefono, def.nombre) : ''}</div>
      </header>
      <div class="cobrar-aqui"><button data-act="iniciar-cobro" data-h="${k}">💵 Cobrar aquí</button><button class="sec" data-act="copiar-wa" data-h="${k}">📋 WhatsApp</button>${h && arr.some(e => !e.facturaId) ? `<button class="sec" data-act="factura-hospital" data-h="${esc(k)}">Factura hospital</button>` : ''}</div>
      ${arr.map(e => itemHTML(e)).join('')}
    </article>`;
  }).join('') : `<p class="vacio">Nada pendiente por cobrar 🎉</p>`;
}

function renderHistorial(fp) {
  const hechos = estudios.filter(e => e.estatus === 'cobrado').filter(e => !fp || (fp === 'aseguradora') === esAseg(e));
  const tarjetas = [];
  // Cobros registrados
  for (const c of cobros.values()) {
    const arr = hechos.filter(e => e.cobroId === c.id);
    if (!arr.length && fp) continue;
    tarjetas.push({ fecha: c.fecha, orden: c.creadoMs || 0, c, arr });
  }
  // Cobros hechos antes de que existiera el historial (o sin registro)
  const sueltos = new Map();
  for (const e of hechos.filter(e => !e.cobroId || !cobros.has(e.cobroId))) {
    const k = `${e.cobradoFecha || ''}|${e.hospitalId || '_'}`;
    if (!sueltos.has(k)) sueltos.set(k, []);
    sueltos.get(k).push(e);
  }
  for (const [k, arr] of sueltos) tarjetas.push({ fecha: k.split('|')[0], orden: 0, arr, hospitalId: k.split('|')[1] });
  tarjetas.sort((x, y) => (y.fecha || '').localeCompare(x.fecha || '') || y.orden - x.orden);

  $('#panel').innerHTML = tarjetas.length ? tarjetas.map(t => {
    const hId = t.c?.hospitalId || t.hospitalId;
    const h = hospitales.get(hId);
    const esperado = t.c ? t.c.esperado : sumar(t.arr);
    const recibido = t.c ? t.c.recibido : esperado;
    const dif = recibido - esperado;
    const fechaTxt = t.fecha ? `${ABREV_DIA[diaSemana(t.fecha)]} ${fechaBonita(t.fecha)}` : 'Sin fecha';
    return `<article class="grupo">
      <header>
        <div><h3>${fechaTxt} · ${esc(h?.nombre || 'Sin hospital')}</h3>
          <small>${t.arr.length} paciente${t.arr.length === 1 ? '' : 's'}${t.c ? '' : ' · registro anterior'}${dif ? ` · esperado ${dinero(esperado)}` : ''}</small>
          ${dif ? `<span class="dif ${dif < 0 ? 'menos' : 'mas'}">${dif < 0 ? 'Te pagaron ' + dinero(-dif) + ' menos' : 'Te pagaron ' + dinero(dif) + ' de más'}</span>` : ''}</div>
        <div class="der"><div style="text-align:right"><small>Recibido</small><strong>${dinero(recibido)}</strong></div></div>
      </header>
      ${t.arr.map(e => itemHTML(e, 'historial')).join('')}
      ${h && estudios.some(e => e.hospitalId === hId && e.estatus === 'cobrado' && !e.facturaId) ? `<div class="pie-cobro"><button class="sec" data-act="factura-hospital" data-h="${esc(hId)}" data-cobro="${esc(t.c?.id || '')}" data-fecha="${esc(t.fecha || '')}">Factura hospital</button></div>` : ''}
      ${t.c ? `<div class="pie-cobro"><button class="sec" data-act="deshacer-cobro" data-cobro="${t.c.id}">↩ Deshacer cobro</button></div>` : ''}
    </article>`;
  }).join('') : '<p class="vacio">Aún no hay cobros.</p>';
}

// Registra un cobro (uno o varios estudios) en una sola operación.
function registrarCobro(ids, recibido) {
  const arr = estudios.filter(e => ids.includes(e.id));
  if (!arr.length) return null;
  const ref = doc(col('cobros'));
  const b = writeBatch(db);
  const esperado = sumar(arr);
  b.set(ref, {
    fecha: hoyISO(), hospitalId: arr[0].hospitalId || '_', estudioIds: ids, n: ids.length,
    esperado, recibido: recibido ?? esperado, creado: serverTimestamp(), creadoMs: Date.now()
  });
  for (const e of arr) b.update(doc(col('estudios'), e.id), { estatus: 'cobrado', cobradoFecha: hoyISO(), cobradoEn: serverTimestamp(), cobroId: ref.id });
  b.commit().catch(err);
  return ref.id;
}
function deshacerCobro(cobroId) {
  const b = writeBatch(db);
  for (const e of estudios.filter(e => e.cobroId === cobroId))
    b.update(doc(col('estudios'), e.id), { estatus: 'pendiente', cobradoFecha: null, cobradoEn: null, cobroId: null });
  b.delete(doc(col('cobros'), cobroId));
  b.commit().catch(err);
}

// Aviso con "Deshacer" para el botón suelto de Cobrado
let toastTimer = null;
function aviso(texto, accion, etiqueta = 'Deshacer') {
  const t = $('#toast');
  $('#toast-txt').textContent = texto;
  $('#toast-btn').textContent = etiqueta;
  $('#toast-btn').onclick = () => { t.hidden = true; accion?.(); };
  $('#toast-btn').hidden = !accion;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 7000);
}

// ---------- Copiar pendientes para WhatsApp
const MES_CORTO = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const fechaWA = iso => iso ? `${+iso.slice(8, 10)} ${MES_CORTO[+iso.slice(5, 7) - 1]}` : 'sin fecha';
function textoWhatsApp(hId) {
  const fp = $('#filtro-pago').value;
  const arr = pendientesDe(hId).filter(e => !fp || (fp === 'aseguradora') === esAseg(e));
  const lineas = arr.map((e, i) => `${i + 1}. ${e.paciente || '—'} - ${e.estudio || '—'} - ${dinero(e.monto)} - ${fechaWA(e.fecha)}`);
  return { n: arr.length, texto: `Pendientes al ${fechaWA(hoyISO())}\n\n${lineas.join('\n')}\n\n*Total: ${arr.length} estudio${arr.length === 1 ? '' : 's'} - ${dinero(sumar(arr))}*` };
}
async function copiarTexto(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch {}
  const ta = document.createElement('textarea');
  ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch {}
  ta.remove();
  return ok;
}
async function copiarWhatsApp(hId) {
  const { n, texto } = textoWhatsApp(hId);
  if (!n) return aviso('No hay pendientes que copiar');
  const ok = await copiarTexto(texto);
  const compartir = navigator.share ? () => navigator.share({ text: texto }).catch(() => {}) : null;
  if (ok) aviso(`Copiado: ${n} paciente${n === 1 ? '' : 's'}. Pégalo en WhatsApp.`, compartir, 'Compartir');
  else if (compartir) compartir();
  else prompt('Copia este texto:', texto);
}

$('#filtro').onchange = () => ir($('#filtro').value === 'facturas' ? 'facturas' : 'panel');
$('#filtro-pago').onchange = renderPanel;
$('#panel').onclick = e => {
  const marca = !e.target.closest('button') && e.target.closest('[data-marcar]');
  if (marca && sesionCobro) {
    const id = marca.dataset.marcar;
    sesionCobro.sel = sesionCobro.sel.includes(id) ? sesionCobro.sel.filter(x => x !== id) : [...sesionCobro.sel, id];
    guardarSesion();
    renderPanel();
    return;
  }
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const id = b.dataset.id;
  const act = b.dataset.act;
  if (act === 'factura-estudio') {
    const estudio = estudios.find(x => x.id === id);
    if (estudio?.facturaId) abrirFactura(facturas.get(estudio.facturaId));
    else if (estudio) abrirFactura(null, [estudio], null);
  }
  if (act === 'factura-limpiar-prueba') {
    localStorage.removeItem('cobros-folio-prueba');
    renderFacturas();
  }
  if (act === 'factura-solicitud') {
    const solicitud = solicitudesCanceladas.has(id) ? null : solicitudes.get(id);
    if (solicitud) abrirFactura(null, estudios.filter(x => !x.facturaId), null, () => false, { ...solicitud, id });
  }
  if (act === 'factura-editar') abrirFactura(facturas.get(id));
  if (act === 'factura-perfil-hospital') {
    const elegibles = estudios.filter(x => x.hospitalId === b.dataset.h && !x.facturaId
      && ['cobrado', 'pendiente'].includes(x.estatus));
    if (!elegibles.length) {
      alert('Este hospital ya tiene vinculados todos sus estudios disponibles.');
      return;
    }
    abrirFactura(null, elegibles, b.dataset.h, () => false);
  }
  if (act === 'factura-hospital') {
    const enHistorial = $('#filtro').value === 'cobrado';
    const elegibles = estudios.filter(x => x.hospitalId === b.dataset.h && !x.facturaId
      && x.estatus === (enHistorial ? 'cobrado' : 'pendiente'));
    const preseleccion = x => !enHistorial || (b.dataset.cobro
      ? x.cobroId === b.dataset.cobro
      : !x.cobroId && (x.cobradoFecha || '') === b.dataset.fecha);
    abrirFactura(null, elegibles, b.dataset.h, preseleccion);
  }
  if (act === 'editar') abrirTarjeta(null, estudios.find(x => x.id === id));
  if (act === 'cobrado') {
    const e1 = estudios.find(x => x.id === id);
    const cid = registrarCobro([id]);
    aviso(`Cobrado: ${e1?.paciente || ''} · ${dinero(e1?.monto)}`, () => deshacerCobro(cid));
  }
  if (act === 'pendiente') actualizar('estudios', id, { estatus: 'pendiente', cobradoFecha: null, cobradoEn: null, cobroId: null });
  if (act === 'copiar-wa') copiarWhatsApp(b.dataset.h);
  if (act === 'iniciar-cobro') { sesionCobro = { hospitalId: b.dataset.h, sel: [] }; guardarSesion(); window.scrollTo(0, 0); renderPanel(); }
  if (act === 'cancelar-cobro') {
    if (!sesionCobro.sel.length || confirm('¿Salir del modo cobro? Se quitan las marcas.')) { sesionCobro = null; guardarSesion(); renderPanel(); }
  }
  if (act === 'deshacer-cobro') {
    const c = cobros.get(b.dataset.cobro);
    if (c && confirm(`¿Deshacer el cobro de ${c.n} paciente${c.n === 1 ? '' : 's'} (${dinero(c.recibido)})? Regresan a pendientes.`)) deshacerCobro(c.id);
  }
};

// ---------- Facturas
const dlgFactura = $('#dlg-factura');
const formFactura = $('#form-factura');
let edicionFactura;
const camposFiscales = ['rfc', 'cp', 'regimen', 'uso', 'concepto'];

window.addEventListener('storage', (event) => {
  if (uid && event.key === 'cobros-folio-prueba' && $('#filtro').value === 'facturas') renderPanel();
});

function renderFacturas() {
  const orden = { solicitada: 0, emitida: 1 };
  const enviadasAbiertas = $('#facturas-enviadas')?.open;
  const canceladas = [...facturas.values()].filter(f => f.estado === 'cancelada').concat([...solicitudesCanceladas.values()]);
  const enviadas = [...facturas.values()].filter(f => f.estado === 'enviada')
    .sort((a, b) => (b.enviadaFecha || b.solicitadaFecha || '').localeCompare(a.enviadaFecha || a.solicitadaFecha || ''));
  const lista = [...facturas.values()].filter(f => f.estado === 'solicitada' || f.estado === 'emitida').sort((a, b) =>
    orden[a.estado] - orden[b.estado] || (b.solicitadaFecha || '').localeCompare(a.solicitadaFecha || ''));
  const disponibles = new Set(estudios.filter(e => !e.facturaId
    && ['cobrado', 'pendiente'].includes(e.estatus)).map(e => e.hospitalId));
  const opciones = [...hospitales.values()].filter(h => disponibles.has(h.id))
    .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
  const accesos = opciones.length ? `<article class="grupo"><h3>Nueva factura de hospital</h3>
    <div class="botones">${opciones.map(h => `<button type="button" class="sec"
      data-act="factura-perfil-hospital" data-h="${esc(h.id)}">${esc(h.nombre)}</button>`).join('')}</div></article>` : '';
  const fechaCompleta = iso => /^\d{4}-\d{2}-\d{2}$/.test(iso || '')
    ? new Date(iso + 'T12:00').toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' }) : 'Sin registrar';
  const tarjetaFactura = f => {
    const link = (id, label) => /^[\w-]+$/.test(id || '')
      ? `<a href="https://drive.google.com/file/d/${id}/view" target="_blank" rel="noopener noreferrer">${label}</a>` : '';
    const enlaces = [link(f.archivoDrive?.pdfId, 'Abrir PDF en Drive'), link(f.archivoDrive?.xmlId, 'XML')].filter(Boolean).join(' · ');
    const fechas = f.estado !== 'solicitada' || f.fechaPagoReal || f.archivoDrive
      ? `<p><strong>${f.emitidaFechaCfdi ? 'Emisión CFDI' : 'Emisión registrada'}</strong> ${fechaCompleta(f.emitidaFechaCfdi || f.emitidaFecha)}
           · <strong>Pago real</strong> ${fechaCompleta(f.fechaPagoReal)}</p>` : '';
    const incluidos = f.estudioIds.map(id => estudios.find(e => e.id === id)).filter(Boolean);
    return `<article class="grupo"><header><div><h3>${ICONOS_FACTURA[f.estado]} ${ESTADOS_FACTURA[f.estado]} · ${esc(f.receptor)}</h3>
      <small>Solicitó ${esc(f.solicitante)}${f.folio ? ' · Folio ' + esc(f.folio) : ''}</small>${fechas}${enlaces ? '<p>' + enlaces + '</p>' : ''}</div>
      <button class="sec" data-act="factura-editar" data-id="${esc(f.id)}">Ver factura</button></header>
      ${incluidos.map(e => itemHTML(e, 'factura')).join('')}</article>`;
  };
  const pendientes = lista.map(tarjetaFactura).join('');
  const archivoEnviadas = enviadas.length
    ? `<details id="facturas-enviadas"${enviadasAbiertas ? ' open' : ''}><summary>Facturas enviadas (${enviadas.length})</summary>
      ${enviadas.map(tarjetaFactura).join('')}
    </details>` : '';
  let folioPrueba;
  let montoPrueba = '';
  let pagoPrueba = '';
  try {
    const guardado = localStorage.getItem('cobros-folio-prueba');
    if (guardado?.startsWith('{')) {
      const { folio, montoCentavos, pago } = JSON.parse(guardado);
      const formas = new Map([
        ['debito', 'Tarjeta de débito'], ['credito', 'Tarjeta de crédito'], ['efectivo', 'Efectivo'],
        ['transferencia', 'Transferencia electrónica (SPEI)'], ['cheque', 'Cheque nominativo'],
        ['otro', 'Otro'], ['pendiente', 'Aún no he pagado']
      ]);
      if (formas.has(pago)) pagoPrueba = ' · Pago: ' + formas.get(pago);
      folioPrueba = folio;
      if (Number.isSafeInteger(montoCentavos) && montoCentavos > 0 && montoCentavos <= 99999999999) {
        const monto = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(montoCentavos / 100);
        montoPrueba = ' · Monto solicitado ' + monto + ' MXN';
      }
    } else {
      folioPrueba = guardado;
    }
  } catch {
    // A blocked or invalid local demo entry should not prevent invoice tracking.
  }
  const prueba = /^PRUEBA-[A-F0-9]{8}$/.test(folioPrueba || '')
    ? `<article class="grupo"><header><div><h3>Solicitud de prueba</h3>
      <small>Folio ${esc(folioPrueba)}${esc(montoPrueba)}${esc(pagoPrueba)} · Solo en este navegador</small></div>
      <button type="button" class="sec" data-act="factura-limpiar-prueba">Quitar prueba</button></header></article>`
    : '';
  const bandeja = [...solicitudes].filter(([id]) => !solicitudesCanceladas.has(id)).sort((a, b) => (b[1].creada?.seconds || 0) - (a[1].creada?.seconds || 0))
    .map(([id, s]) => `<article class="grupo"><header><div><h3>${esc(s.nombre)}</h3>
      <small>${esc(id)} · ${s.montoCentavos / 100} MXN</small></div>
      <button type="button" class="sec" data-act="factura-solicitud" data-id="${esc(id)}">Revisar solicitud</button>
    </header></article>`).join('');
  const aviso = errorSolicitudes ? '<p class="vacio">No se pudo cargar la bandeja de solicitudes.</p>' : '';
  const archivoCanceladas = canceladas.length ? `<details><summary>Solicitudes canceladas (${canceladas.length})</summary>
    ${canceladas.sort((a, b) => (b.canceladaFecha || '').localeCompare(a.canceladaFecha || ''))
      .map(f => `<article class="grupo"><h3>${esc(f.receptor)}</h3><small>Cancelada ${esc(fechaBonita(f.canceladaFecha) || '')}</small></article>`).join('')}
    </details>` : '';
  const vacio = bandeja || prueba || pendientes || aviso ? '' : '<p class="vacio">No hay facturas pendientes.</p>';
  $('#panel').innerHTML = aviso + bandeja + prueba + accesos + pendientes + vacio + archivoEnviadas + archivoCanceladas;
}

function abrirFactura(f, candidatos = [], hospitalId, preseleccion = () => true, solicitud = null) {
  if (!f && !solicitud && !candidatos.length) return;
  const hospital = hospitales.get(f?.hospitalId || hospitalId);
  const esHospital = f ? f.tipo === 'hospital' : Boolean(hospitalId);
  const ultima = esHospital && !f ? [...facturas.values()].filter(item =>
    item.tipo === 'hospital' && item.hospitalId === hospitalId && item.emitidaFecha)
    .sort((a, b) => b.emitidaFecha.localeCompare(a.emitidaFecha))[0] : null;
  const datosReceptor = f || (esHospital ? hospital?.perfilFactura || ultima : null);
  edicionFactura = { f, hospitalId: f?.hospitalId || hospitalId, uid, esHospital, solicitud };
  const incluidos = f ? f.estudioIds.map(id => estudios.find(e => e.id === id)).filter(Boolean) : candidatos;
  const receptor = solicitud?.nombre || datosReceptor?.receptor || (esHospital ? hospital?.nombre : candidatos[0]?.paciente);
  formFactura.reset();
  $('#factura-titulo').textContent = f ? 'Seguimiento de factura' : hospitalId ? 'Factura para hospital' : 'Factura individual';
  $('#factura-receptor').value = receptor || '';
  $('#factura-solicitante').value = datosReceptor?.solicitante || receptor || '';
  $('#factura-correo').value = solicitud?.correo || datosReceptor?.correoEntrega || '';
  const entrada = solicitud || f?.solicitudWeb;
  $('#factura-solicitud-detalle').hidden = !entrada;
  $('#factura-solicitud-detalle').textContent = entrada ? [
    entrada.id, 'RFC: ' + entrada.rfc, 'CP: ' + entrada.cp, entrada.direccion,
    'Régimen: ' + entrada.regimen, 'Uso: ' + entrada.uso,
    'Monto solicitado: ' + (entrada.montoCentavos / 100).toFixed(2) + ' MXN',
    'Pago reportado: ' + entrada.pago
  ].join(' · ') : '';
  $('#factura-perfil').hidden = !esHospital;
  $('#factura-recordar-label').hidden = !hospital;
  $('#factura-guardar-perfil').hidden = !hospital;
  $('#factura-perfil-aviso').textContent = '';
  $('#factura-recordar').checked = !f;
  $('#factura-acciones-sat').hidden = !esHospital;
  $('#factura-copiar').textContent = 'Copiar borrador';
  for (const campo of camposFiscales) {
    $('#factura-' + campo).value = datosReceptor?.datosFiscales?.[campo] || '';
  }
  $('#factura-monto').value = f?.montoFactura ?? '';
  $('#factura-neto').value = f?.calculoExento?.neto ?? '';
  $('#factura-isr').value = f?.calculoExento?.tasa ?? datosReceptor?.tasaRetencion ?? '';
  actualizarCalculoFactura();
  $('#factura-estado').value = f?.estado || 'solicitada';
  $('#factura-anular-solicitud').hidden = !solicitud && !puedeCancelarSolicitud(f);
  $('#factura-folio').value = f?.folio || '';
  $('#factura-fecha-pago').value = f?.fechaPagoReal || '';
  $('#factura-fechas').textContent = f ? [
    f.solicitadaFecha && 'Solicitud ' + fechaBonita(f.solicitadaFecha),
    f.emitidaFecha && 'Emisión ' + fechaBonita(f.emitidaFecha),
    f.enviadaFecha && 'Envío ' + fechaBonita(f.enviadaFecha)
  ].filter(Boolean).join(' · ') : '';
  resetEntregaFactura(f);
  $('#factura-estudios').innerHTML = incluidos.map(e => `<label class="factura-estudio">
    <input type="checkbox" name="estudioFactura" value="${esc(e.id)}" ${f || preseleccion(e) ? 'checked' : ''} ${f || (!hospitalId && !solicitud) ? 'disabled' : ''}>
    <span>${esc(e.paciente || '—')} · ${esc(e.estudio)}${e.fecha ? ' · ' + fechaBonita(e.fecha) : ''}</span><strong>${dinero(e.monto)}</strong>
    </label>`).join('');
  renderTotalFactura();
  dlgFactura.showModal();
}

function puedeCancelarSolicitud(f) {
  return f?.estado === 'solicitada' && !f.folio?.trim() && !f.emitidaFecha && !f.entregaCorreo;
}

$('#factura-anular-solicitud').onclick = async () => {
  const { f, solicitud, uid: propietario } = edicionFactura;
  if (!uid || uid !== propietario || (!solicitud && !puedeCancelarSolicitud(f)) || $('#factura-folio').value.trim()) return;
  const mensaje = solicitud ? '¿Cancelar esta solicitud del portal? Saldrá de la bandeja.'
    : '¿Cancelar esta solicitud en Cobros? Sus estudios quedarán disponibles para otra factura.';
  if (!confirm(mensaje + ' Úsalo solo si no timbraste el CFDI en el SAT.')) return;
  const controls = ['#factura-anular-solicitud', '#factura-guardar', '#factura-cancelar', '#factura-guardar-perfil', '#factura-adjuntos', '#factura-enviar']
    .map(selector => [$(selector), $(selector).disabled]);
  for (const [control] of controls) control.disabled = true;
  try {
    if (solicitud) {
      const pendienteRef = doc(db, 'solicitudesFactura', solicitud.id);
      const archivoRef = doc(col('solicitudesCanceladas'), solicitud.id);
      await runTransaction(db, async tx => {
        const [pendiente, archivo] = await Promise.all([tx.get(pendienteRef), tx.get(archivoRef)]);
        if (!pendiente.exists() || pendiente.get('facturaId')) {
          throw Error('La solicitud ya fue vinculada o dejó de estar disponible.');
        }
        if (!archivo.exists()) {
          tx.set(archivoRef, { receptor: pendiente.get('nombre'), canceladaFecha: hoyISO() });
        }
      });
      dlgFactura.close();
      return;
    }
    const ref = doc(col('facturas'), f.id);
    await runTransaction(db, async tx => {
      const actual = (await tx.get(ref)).data();
      if (!puedeCancelarSolicitud(actual) || actual.revision !== f.revision) {
        throw Error('La solicitud cambió o ya tiene una factura emitida. Vuelve a abrirla.');
      }
      const refs = [...new Set(actual.estudioIds || [])].map(id => doc(col('estudios'), id));
      const snapshots = await Promise.all(refs.map(study => tx.get(study)));
      for (const snapshot of snapshots) {
        if (snapshot.exists() && snapshot.get('facturaId') === f.id) {
          tx.update(snapshot.ref, { facturaId: deleteField() });
        }
      }
      tx.update(ref, { estado: 'cancelada', canceladaFecha: hoyISO(), revision: (actual.revision || 0) + 1 });
    });
    dlgFactura.close();
  } catch (error) {
    err(error);
  } finally {
    for (const [control, disabled] of controls) control.disabled = disabled;
  }
};

function idsFactura() {
  return [...formFactura.querySelectorAll('[name="estudioFactura"]:checked')].map(i => i.value);
}

function renderTotalFactura() {
  const ids = idsFactura();
  const total = sumar(estudios.filter(e => ids.includes(e.id)));
  $('#factura-monto').placeholder = total > 0 ? dinero(total) : 'Selecciona los estudios';
  $('#factura-total').textContent = `${ids.length} estudio(s) · Honorarios ${dinero(total)}`;
}

function calcularFacturaExenta() {
  const tasa = Number($('#factura-isr').value);
  const input = $('#factura-neto');
  const neto = Math.round(input.valueAsNumber * 100);
  if (![10, 1.25].includes(tasa) || !input.validity.valid || !Number.isSafeInteger(neto) || neto <= 0) return null;
  const base = Math.round(neto / (1 - tasa / 100));
  const retencion = Math.round(base * tasa / 100);
  return { tasa, base: base / 100, retencion: retencion / 100, neto: neto / 100 };
}

function actualizarCalculoFactura() {
  const calculo = calcularFacturaExenta();
  const coincide = calculo && Number($('#factura-monto').value) === calculo.base;
  $('#factura-calculo').textContent = coincide
    ? `IVA exento · ISR retenido ${dinero(calculo.retencion)} · Neto ${dinero(calculo.neto)}` : '';
  return coincide ? calculo : null;
}

$('#factura-calcular').onclick = () => {
  const calculo = calcularFacturaExenta();
  if (!calculo) {
    alert('Indica un neto válido y la tasa de ISR confirmada.');
    return;
  }
  $('#factura-monto').value = calculo.base.toFixed(2);
  actualizarCalculoFactura();
};
for (const id of ['factura-neto', 'factura-isr', 'factura-monto']) {
  $('#' + id).oninput = actualizarCalculoFactura;
}

$('#factura-estudios').onchange = renderTotalFactura;
$('#factura-copiar').onclick = async () => {
  if (!formFactura.reportValidity()) return;
  const ids = idsFactura();
  const campos = [
    ['Nombre o razón social', 'receptor'], ['RFC', 'rfc'], ['Código postal fiscal', 'cp'],
    ['Régimen fiscal', 'regimen'], ['Uso del CFDI', 'uso'], ['Concepto', 'concepto']
  ];
  const borrador = campos.map(([etiqueta, campo]) => etiqueta + ': ' + $('#factura-' + campo).value.trim());
  const monto = $('#factura-monto').value || sumar(estudios.filter(e => ids.includes(e.id)));
  borrador.push('Monto (MXN): ' + Number(monto).toFixed(2));
  const calculo = actualizarCalculoFactura();
  if (calculo) borrador.push('IVA: Exento', `ISR retenido (${calculo.tasa}%): ${calculo.retencion.toFixed(2)}`,
    'Neto (MXN): ' + calculo.neto.toFixed(2));
  try {
    await navigator.clipboard.writeText(borrador.join('\n'));
    $('#factura-copiar').textContent = 'Borrador copiado';
  } catch {
    alert('No se pudo copiar el borrador. Puedes copiar los datos desde la ficha.');
  }
};
$('#factura-cancelar').onclick = () => dlgFactura.close();
dlgFactura.addEventListener('cancel', e => { if ($('#factura-guardar').disabled) e.preventDefault(); });

let adjuntosEntrega = null;
let correoAutorizado = null;

function resetEntregaFactura(f) {
  adjuntosEntrega = null;
  $('#factura-entrega').hidden = !f;
  $('#factura-adjuntos').value = '';
  $('#factura-copia-correo').checked = true;
  const archivar = f?.estado === 'enviada' && f.folio && !f.archivoDrive?.pdfId;
  $('#factura-adjuntos').disabled = !archivar && (!f?.correoEntrega || f.estado === 'enviada' || !!f.entregaCorreo);
  $('#factura-enviar').textContent = archivar ? 'Guardar PDF y XML en Drive' : 'Enviar XML y PDF';
  $('#factura-enviar').disabled = true;
  $('#factura-liberar-envio').hidden = !f?.entregaCorreo || f.estado === 'enviada';
  $('#factura-entrega-destino').textContent = f?.correoEntrega ? 'Destino: ' + f.correoEntrega : '';
  $('#factura-entrega-aviso').textContent = f?.entregaCorreo?.mensajeId
    ? 'Gmail confirmó el envío a ' + f.entregaCorreo.destino + '.'
    : f?.estado === 'enviada' ? 'La ficha ya está marcada como enviada.'
    : f?.entregaCorreo ? 'Envío sin confirmar. Revisa Enviados en Gmail. Si el correo salió, marca Enviada y guarda el folio.'
    : !f?.correoEntrega ? 'Guarda el correo de entrega en la ficha antes de adjuntar los archivos.' : '';
}

function validarEntrega(f, files) {
  const fiscal = f?.datosFiscales?.rfc || f?.solicitudWeb?.rfc || '';
  if (!f?.correoEntrega || !f.estudioIds?.length || fiscal.toUpperCase() !== files.rfc) {
    throw Error('El RFC del XML debe coincidir con el de la ficha, que debe tener correo y estudios vinculados.');
  }
  const neto = f.calculoExento?.neto ?? f.montoFactura;
  const total = neto == null ? f.solicitudWeb?.montoCentavos : amountInCents(neto);
  if (total !== files.total) throw Error('El total del XML no coincide con el importe guardado en Cobros.');
  if (f.folio && f.folio.trim().toUpperCase() !== files.uuid) throw Error('El folio del XML no coincide con el de la ficha.');
}

$('#factura-adjuntos').onchange = async event => {
  const current = edicionFactura;
  const selected = event.currentTarget.files;
  const version = {};
  adjuntosEntrega = version;
  $('#factura-enviar').disabled = true;
  $('#factura-entrega-aviso').textContent = '';
  if (!selected.length) return;
  try {
    const files = await readAttachments([...selected]);
    validarEntrega(current.f, files);
    if (edicionFactura !== current || adjuntosEntrega !== version) return;
    adjuntosEntrega = files;
    $('#factura-enviar').disabled = false;
    $('#factura-entrega-aviso').textContent = 'Archivos listos. Folio: ' + files.uuid;
  } catch (error) {
    if (edicionFactura === current && adjuntosEntrega === version) {
      $('#factura-entrega-aviso').textContent = error.message;
    }
  }
};

$('#factura-liberar-envio').onclick = async () => {
  const { f, uid: propietario } = edicionFactura;
  if (!f?.entregaCorreo || uid !== propietario) return;
  if (Date.now() - (f.entregaCorreo.inicio?.toMillis() ?? 0) < 120000) {
    $('#factura-entrega-aviso').textContent = 'Espera dos minutos desde el intento anterior y revisa Enviados.';
    return;
  }
  if (!confirm('¿Ya comprobaste en Enviados de Gmail que el correo con este folio no salió?')) return;
  const boton = $('#factura-liberar-envio');
  boton.disabled = true;
  try {
    const ref = doc(col('facturas'), f.id);
    await runTransaction(db, async tx => {
      const actual = (await tx.get(ref)).data();
      if (!actual || ['enviada', 'cancelada'].includes(actual.estado) || actual.entregaCorreo?.mensajeId
          || actual.entregaCorreo?.intento !== f.entregaCorreo.intento) {
        throw Error('La ficha cambió. Vuelve a abrirla para revisar el estado.');
      }
      tx.update(ref, { entregaCorreo: null });
    });
    edicionFactura.f = { ...f, entregaCorreo: null };
    resetEntregaFactura(edicionFactura.f);
  } catch (error) {
    $('#factura-entrega-aviso').textContent = error.message;
  } finally {
    boton.disabled = false;
  }
};

const pickerBrowserKey = 'AIzaSyAWJ41aWraMe-AIQ1J1RkpOxI4nbWhJ1RQ';
const driveSettingsRef = () => doc(col('configuracion'), 'archivoFacturas');

function mostrarCarpetaFacturas(folder) {
  const link = $('#drive-facturas-enlace');
  const linked = /^[\w-]+$/.test(folder?.id || '');
  $('#configurar-drive-facturas').textContent = linked ? 'Cambiar carpeta de facturas en Drive' : 'Elegir carpeta de facturas en Drive';
  $('#drive-facturas-vinculada').hidden = !linked;
  link.textContent = linked ? folder.nombre || 'Abrir carpeta en Drive' : '';
  if (linked) link.href = 'https://drive.google.com/drive/folders/' + folder.id;
  else link.removeAttribute('href');
}

$('#configurar-drive-facturas').onclick = async event => {
  const boton = event.currentTarget;
  const user = auth.currentUser;
  if (!user || user.uid !== uid) return;
  const status = $('#drive-facturas-estado');
  boton.disabled = true;
  status.textContent = 'Abriendo el selector de Drive…';
  try {
    const token = await gmailAccess(user);
    const folder = await pickArchiveFolder(token, pickerBrowserKey, firebaseConfig.messagingSenderId);
    if (!folder) { status.textContent = ''; return; }
    if (!/^[\w-]+$/.test(folder.id) || user.uid !== uid) throw Error('La carpeta seleccionada no es válida.');
    const check = await fetch('https://www.googleapis.com/drive/v3/files/' + folder.id
      + '?fields=id,name,mimeType,capabilities(canAddChildren)&supportsAllDrives=true',
      { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(20000) });
    if (!check.ok) throw Error('Drive no concedió acceso a la carpeta seleccionada.');
    const data = await check.json();
    if (data.mimeType !== 'application/vnd.google-apps.folder' || !data.capabilities?.canAddChildren) {
      throw Error('Selecciona una carpeta de Drive donde puedas agregar archivos.');
    }
    if (user.uid !== uid) throw Error('La sesión de Cobros cambió.');
    await setDoc(driveSettingsRef(), { id: data.id, nombre: data.name });
    status.textContent = 'Carpeta guardada: ' + data.name;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    boton.disabled = false;
  }
};

function gmailAccess(user) {
  if (correoAutorizado?.uid === user.uid && correoAutorizado.until > Date.now()) {
    return Promise.resolve(correoAutorizado.token);
  }
  const provider = new GoogleAuthProvider();
  provider.addScope('https://www.googleapis.com/auth/gmail.send');
  provider.addScope('https://www.googleapis.com/auth/drive.file');
  provider.setCustomParameters({ login_hint: user.email });
  return reauthenticateWithPopup(user, provider).then(result => {
    const token = GoogleAuthProvider.credentialFromResult(result)?.accessToken;
    if (!token || result.user.uid !== user.uid) throw Error('Autoriza Gmail con tu cuenta de Cobros.');
    correoAutorizado = { token, uid: user.uid, until: Date.now() + 10 * 60 * 1000 };
    return token;
  });
}

$('#factura-enviar').onclick = async () => {
  const { f, uid: propietario } = edicionFactura;
  const user = auth.currentUser;
  const files = adjuntosEntrega;
  if (!files?.uuid || !f || user?.uid !== propietario || uid !== propietario) return;
  const archivar = f.estado === 'enviada';
  const copia = !archivar && $('#factura-copia-correo').checked ? user.email : '';
  const detalleCopia = copia ? '\nCopia oculta: ' + copia : '';
  const detalleNombres = describesNamedStudies(f, files) ? '\nEl correo incluirá los nombres de los pacientes vinculados.' : '';
  if (!confirm(archivar ? '¿Guardar el PDF y el XML en la carpeta de facturas de Drive?' :
    '¿Enviar el XML y el PDF de esta factura a ' + f.correoEntrega + '?' + detalleCopia + detalleNombres)) return;
  const ref = doc(col('facturas'), f.id);
  const reservation = { intento: crypto.randomUUID(), destino: f.correoEntrega, uuid: files.uuid, ...(copia ? { copia } : {}) };
  const selectors = ['#factura-enviar', '#factura-adjuntos', '#factura-guardar', '#factura-cancelar', '#factura-guardar-perfil', '#factura-copia-correo', '#factura-anular-solicitud'];
  for (const selector of selectors) $(selector).disabled = true;
  const status = $('#factura-entrega-aviso');
  let reserved = false;
  let gmailStarted = false;
  let retry = false;
  status.textContent = 'Autorizando el envío con Gmail…';
  try {
    const linked = (f.estudioIds || []).map(id => estudios.find(study => study.id === id)).filter(Boolean);
    if (!archivar && describesNamedStudies(f, files) && linked.length !== f.estudioIds.length) {
      throw Error('Espera a que Cobros cargue todos los estudios vinculados antes de enviar.');
    }
    const raw = archivar ? null : attachmentMessage(user.email, f.correoEntrega, files, copia, f, linked);
    const token = await gmailAccess(user);
    const folder = (await getDoc(driveSettingsRef())).data();
    if (!/^[\w-]+$/.test(folder?.id || '')) throw Error('Elige la carpeta de facturas en Ajustes antes de enviar.');
    if (archivar) {
      await archiveSentInvoice(ref, f, files, token, folder.id, reservation.intento);
      status.textContent = 'El XML y el PDF quedaron guardados en Drive.';
      return;
    }
    await runTransaction(db, async tx => {
      const actual = (await tx.get(ref)).data();
      if (!actual || actual.revision !== f.revision || actual.estado === 'enviada' || actual.entregaCorreo) {
        throw Error('La factura cambió o ya tiene un envío registrado. Vuelve a abrirla.');
      }
      validarEntrega(actual, files);
      tx.update(ref, { entregaCorreo: { ...reservation, inicio: serverTimestamp() } });
    });
    reserved = true;
    status.textContent = 'Guardando el XML y el PDF en Drive…';
    const archivoDrive = await archiveAttachments(token, folder.id, files);
    await runTransaction(db, async tx => {
      if ((await tx.get(ref)).get('entregaCorreo.intento') !== reservation.intento) {
        throw Error('El registro de envío cambió.');
      }
      tx.update(ref, { archivoDrive, emitidaFechaCfdi: files.fechaEmision });
    });
    gmailStarted = true;
    status.textContent = 'Enviando el XML y el PDF…';
    const result = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      signal: AbortSignal.timeout(60000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw })
    });
    if (!result.ok) {
      if ([400, 401, 403, 404, 413, 429].includes(result.status)) {
        if ([401, 403].includes(result.status)) correoAutorizado = null;
        await runTransaction(db, async tx => {
          if ((await tx.get(ref)).get('entregaCorreo.intento') === reservation.intento) {
            tx.update(ref, { entregaCorreo: null });
          }
        });
        reserved = false;
        throw Error('Gmail rechazó el envío. Revisa el permiso de envío y vuelve a intentarlo.');
      }
      throw Error('Gmail no confirmó el envío.');
    }
    const { id: mensajeId } = await result.json();
    if (!mensajeId) throw Error('Gmail no devolvió un identificador.');
    await runTransaction(db, async tx => {
      const actual = (await tx.get(ref)).data();
      if (actual?.entregaCorreo?.intento !== reservation.intento) throw Error('El registro de envío cambió.');
      const hoy = hoyISO();
      tx.update(ref, {
        estado: 'enviada', folio: files.uuid, revision: (actual.revision || 0) + 1,
        emitidaFecha: files.fechaEmision, enviadaFecha: hoy,
        entregaCorreo: { ...reservation, mensajeId, fecha: serverTimestamp() }
      });
    });
    status.textContent = 'Gmail aceptó el correo. La factura quedó marcada como enviada.';
    notifySendComplete(f, files.uuid);
  } catch (error) {
    if (reserved && !gmailStarted) {
      try {
        await runTransaction(db, async tx => {
          if ((await tx.get(ref)).get('entregaCorreo.intento') === reservation.intento) {
            tx.update(ref, { entregaCorreo: null });
          }
        });
        reserved = false;
      } catch { /* The owner can resume after checking the reservation. */ }
    }
    status.textContent = reserved ? 'El envío quedó sin confirmar. Revisa Enviados en Gmail antes de reenviar.'
      : error.code?.startsWith('auth/') ? 'No se completó la autorización de Gmail.' : error.message;
    retry = !reserved;
  } finally {
    for (const selector of selectors.slice(2)) $(selector).disabled = false;
    $('#factura-enviar').disabled = $('#factura-adjuntos').disabled = !retry;
  }
};

async function archiveSentInvoice(ref, invoice, files, token, folderId, attempt) {
  await runTransaction(db, async tx => {
    const actual = (await tx.get(ref)).data();
    if (actual?.estado !== 'enviada' || actual.revision !== invoice.revision || actual.archivoDrive?.pdfId) {
      throw Error('La ficha cambió. Vuelve a abrirla para revisar su archivo.');
    }
    validarEntrega(actual, files);
    if (Date.now() - (actual.archivoDriveEnCurso?.inicio?.toMillis() ?? 0) < 180000) {
      throw Error('Esta factura ya se está archivando. Vuelve a abrirla en unos minutos.');
    }
    tx.update(ref, { archivoDriveEnCurso: { attempt, inicio: serverTimestamp() } });
  });
  try {
    const archivoDrive = await archiveAttachments(token, folderId, files);
    await runTransaction(db, async tx => {
      const actual = (await tx.get(ref)).data();
      if (actual?.archivoDriveEnCurso?.attempt !== attempt || actual.revision !== invoice.revision) {
        throw Error('La ficha cambió durante el archivo.');
      }
      tx.update(ref, { archivoDrive, emitidaFechaCfdi: files.fechaEmision, archivoDriveEnCurso: null });
    });
  } catch (error) {
    await runTransaction(db, async tx => {
      if ((await tx.get(ref)).get('archivoDriveEnCurso.attempt') === attempt) {
        tx.update(ref, { archivoDriveEnCurso: null });
      }
    }).catch(() => {});
    throw error;
  }
}

function notifySendComplete(f, folio) {
  $('#factura-estado').value = 'enviada';
  $('#factura-folio').value = folio;
  edicionFactura.f = { ...f, estado: 'enviada', folio, revision: (f.revision || 0) + 1 };
}

function datosPerfilFactura() {
  const datosFiscales = Object.fromEntries(camposFiscales.map(campo => {
    const valor = $('#factura-' + campo).value.trim();
    return [campo, campo === 'rfc' || campo === 'uso' ? valor.toUpperCase() : valor];
  }));
  const tasa = Number($('#factura-isr').value);
  return {
    receptor: $('#factura-receptor').value.trim(),
    solicitante: $('#factura-solicitante').value.trim(),
    correoEntrega: $('#factura-correo').value.trim(),
    datosFiscales,
    tasaRetencion: [10, 1.25].includes(tasa) ? tasa : null
  };
}

$('#factura-guardar-perfil').onclick = async () => {
  const { uid: propietario, hospitalId, esHospital } = edicionFactura;
  if (!uid || uid !== propietario || !esHospital || !hospitalId) return;
  const perfilFactura = datosPerfilFactura();
  if (!perfilFactura.receptor || !perfilFactura.solicitante) {
    $('#factura-perfil-aviso').textContent = 'Indica el receptor y quién solicitó la factura.';
    return;
  }
  for (const campo of ['factura-correo', 'factura-cp', 'factura-regimen']) {
    if (!$('#' + campo).reportValidity()) return;
  }
  const boton = $('#factura-guardar-perfil');
  boton.disabled = true;
  try {
    await updateDoc(doc(col('hospitales'), hospitalId), { perfilFactura });
    $('#factura-perfil-aviso').textContent = 'Perfil guardado.';
  } catch (error) {
    err(error);
  } finally {
    boton.disabled = false;
  }
};

formFactura.onsubmit = async event => {
  event.preventDefault();
  const { f, hospitalId, uid: propietario, esHospital, solicitud } = edicionFactura;
  if (!uid || uid !== propietario) return;
  const ids = idsFactura();
  const estado = $('#factura-estado').value;
  const solicitante = $('#factura-solicitante').value.trim();
  const receptor = $('#factura-receptor').value.trim();
  const folio = $('#factura-folio').value.trim();
  const correoEntrega = $('#factura-correo').value.trim();
  const fechaPagoReal = $('#factura-fecha-pago').value || null;
  if (!solicitante || !receptor || (!f && !ids.length)) {
    alert('Indica quién solicitó la factura, a quién va dirigida y qué estudios incluye.');
    return;
  }
  const recordar = esHospital && hospitalId && $('#factura-recordar').checked;
  const limite = recordar || solicitud ? 498 : 499;
  if (!f && ids.length > limite) { alert(`Selecciona hasta ${limite} estudios por factura.`); return; }
  const { datosFiscales, tasaRetencion } = datosPerfilFactura();
  const monto = $('#factura-monto').value;
  const calculoExento = esHospital ? actualizarCalculoFactura() : null;
  const perfilRef = recordar ? doc(col('hospitales'), hospitalId) : null;
  const ref = f ? doc(col('facturas'), f.id) : doc(col('facturas'));
  const solicitudRef = solicitud ? doc(db, 'solicitudesFactura', solicitud.id) : null;
  const refs = f ? [] : ids.map(id => doc(col('estudios'), id));
  const guardar = $('#factura-guardar');
  guardar.disabled = true;
  $('#factura-cancelar').disabled = true;
  try {
    await runTransaction(db, async tx => {
      const actual = f ? (await tx.get(ref)).data() : null;
      if (f && (!actual || actual.estado === 'cancelada' || actual.revision !== f.revision)) {
        throw Error('La factura cambió en otro dispositivo. Ciérrala y vuelve a abrirla.');
      }
      if (actual?.entregaCorreo && (estado !== 'enviada'
          || folio.toUpperCase() !== actual.entregaCorreo.uuid || correoEntrega !== actual.entregaCorreo.destino)) {
        throw Error('La ficha tiene un envío registrado. Vuelve a abrirla para consultar su estado.');
      }
      if (solicitudRef) {
        const [pendiente, archivo] = await Promise.all([
          tx.get(solicitudRef), tx.get(doc(col('solicitudesCanceladas'), solicitud.id))
        ]);
        if (archivo.exists()) throw Error('La solicitud ya fue cancelada en Cobros.');
        if (!pendiente.exists() || pendiente.get('facturaId')) throw Error('La solicitud ya fue vinculada.');
      }
      const docs = await Promise.all(refs.map(r => tx.get(r)));
      if (docs.some(d => !d.exists() || d.data().facturaId || (hospitalId && d.data().hospitalId !== hospitalId))) {
        throw Error('Algún estudio cambió o ya tiene factura. Vuelve a abrir la selección.');
      }
      const hoy = hoyISO();
      const datos = {
        estado, solicitante, receptor, folio, correoEntrega, fechaPagoReal,
        ...(actual?.entregaCorreo && !actual.entregaCorreo.mensajeId ? {
          entregaCorreo: { ...actual.entregaCorreo, confirmadoManual: true, fecha: serverTimestamp() }
        } : {}),
        ...(esHospital ? {
          datosFiscales,
          calculoExento,
          montoFactura: monto ? Number(monto) : f?.montoFactura ?? Math.round(sumar(docs.map(d => d.data())) * 100) / 100
        } : {}),
        revision: (actual?.revision || 0) + 1,
        solicitadaFecha: actual?.solicitadaFecha || hoy,
        emitidaFecha: estado === 'solicitada' ? null : actual?.emitidaFecha || hoy,
        enviadaFecha: estado === 'enviada' ? actual?.enviadaFecha || hoy : null
      };
      if (f) tx.update(ref, datos);
      else {
        tx.set(ref, { ...datos, ...(solicitud ? { solicitudId: solicitud.id, solicitudWeb: solicitud } : {}), estudioIds: ids, hospitalId: hospitalId || docs[0].data().hospitalId || null,
          tipo: hospitalId ? 'hospital' : 'individual' });
        for (const estudioRef of refs) tx.update(estudioRef, { facturaId: ref.id });
      }
      if (solicitudRef) tx.update(solicitudRef, { facturaId: ref.id });
      if (perfilRef) tx.update(perfilRef, { perfilFactura: { receptor, solicitante, correoEntrega, datosFiscales, tasaRetencion } });
    });
    dlgFactura.close();
  } catch (error) {
    err(error);
  } finally {
    guardar.disabled = false;
    $('#factura-cancelar').disabled = false;
  }
};

// Confirmar cobro: resumen + lo que recibiste
const dlgCobro = $('#dlg-cobro');
$('#btn-confirmar-cobro').onclick = () => {
  if (!sesionCobro) return;
  const sel = pendientesDe(sesionCobro.hospitalId).filter(e => sesionCobro.sel.includes(e.id));
  if (!sel.length) return;
  const total = sumar(sel);
  $('#cobro-titulo').textContent = `${hospitales.get(sesionCobro.hospitalId)?.nombre || 'Cobro'}`;
  $('#cobro-lista').innerHTML = sel.map(e => `<div class="fila-res"><span>${esc(e.paciente || '—')} <small>${esc(e.estudio)}</small></span><b>${dinero(e.monto)}</b></div>`).join('')
    + `<div class="fila-res total"><span>Total esperado (${sel.length})</span><b>${dinero(total)}</b></div>`;
  $('#cobro-recibido').value = total;
  $('#cobro-recibido').dataset.esperado = total;
  difCobro();
  dlgCobro.showModal();
};
function difCobro() {
  const esp = +$('#cobro-recibido').dataset.esperado || 0;
  const rec = +$('#cobro-recibido').value || 0;
  const d = rec - esp;
  const el = $('#cobro-dif');
  el.className = 'dif ' + (d < 0 ? 'menos' : d > 0 ? 'mas' : '');
  el.textContent = d === 0 ? '✓ Coincide con lo esperado' : d < 0 ? `Te están pagando ${dinero(-d)} menos` : `Te están pagando ${dinero(d)} de más`;
}
$('#cobro-recibido').oninput = difCobro;
$('#cobro-cancelar').onclick = () => dlgCobro.close();
$('#form-cobro').onsubmit = ev => {
  ev.preventDefault();
  const rec = Number($('#cobro-recibido').value);
  if (!(rec >= 0)) { alert('Escribe cuánto recibiste'); return; }
  const n = sesionCobro.sel.length;
  registrarCobro([...sesionCobro.sel], rec);
  sesionCobro = null; guardarSesion();
  dlgCobro.close();
  renderPanel();
  aviso(`Cobro registrado: ${n} paciente${n === 1 ? '' : 's'} · ${dinero(rec)}. Lo ves en Cobrados.`);
};

// ---------- 3. Producción
const C_COBRADO = '#3987e5', C_PEND = '#d95926';
let prodModo = 'generado', prodDiaSel = null;

function diasPeriodo() {
  const p = $('#prod-periodo').value, hoy = hoyISO();
  let desde;
  if (p === 'mes') desde = hoy.slice(0, 8) + '01';
  else desde = sumarDias(hoy, -(+p - 1));
  const dias = [];
  for (let d = desde; d <= hoy; d = sumarDias(d, 1)) dias.push(d);
  return dias;
}
const dineroCorto = n => n >= 1000 ? `$${(n / 1000).toLocaleString('es-MX', { maximumFractionDigits: n >= 10000 ? 0 : 1 })}k` : `$${Math.round(n)}`;

// Lo que realmente entró por un estudio (si en caja pagaron distinto, se reparte proporcional).
function montoRecibido(e) {
  const c = e.cobroId && cobros.get(e.cobroId);
  if (!c || !c.esperado || c.recibido === c.esperado) return +e.monto || 0;
  return (+e.monto || 0) * (c.recibido / c.esperado);
}
function renderProduccion() {
  if (!$('#v-produccion')) return;
  const dias = diasPeriodo();
  const clave = prodModo === 'generado' ? 'fecha' : 'cobradoFecha';
  const base = prodModo === 'generado' ? estudios : estudios.filter(e => e.estatus === 'cobrado');
  const porDia = new Map(dias.map(d => [d, { cobrado: 0, pendiente: 0, n: 0, aseg: 0 }]));
  for (const e of base) {
    const d = porDia.get(e[clave]);
    if (!d) continue;
    const m = prodModo === 'cobrado' ? montoRecibido(e) : (+e.monto || 0);
    if (e.estatus === 'cobrado') d.cobrado += m; else d.pendiente += m;
    if (esAseg(e)) d.aseg += m;
    d.n++;
  }
  const filas = dias.map(d => ({ d, ...porDia.get(d), total: porDia.get(d).cobrado + porDia.get(d).pendiente }));
  const total = filas.reduce((s, f) => s + f.total, 0);
  const trabajados = filas.filter(f => f.n);
  const mejor = trabajados.reduce((m, f) => (!m || f.total > m.total ? f : m), null);
  const aseg = filas.reduce((s, f) => s + f.aseg, 0);
  const nEst = filas.reduce((s, f) => s + f.n, 0);

  $('#prod-kpis').innerHTML = `
    <div class="kpi"><small>${prodModo === 'generado' ? 'Generado' : 'Cobrado'}</small><b>${dinero(total)}</b><span>${nEst} estudio${nEst === 1 ? '' : 's'}</span></div>
    <div class="kpi"><small>Promedio por día trabajado</small><b>${dinero(trabajados.length ? total / trabajados.length : 0)}</b><span>${trabajados.length} día${trabajados.length === 1 ? '' : 's'} con estudios</span></div>
    <div class="kpi"><small>Mejor día</small><b>${mejor ? dinero(mejor.total) : '—'}</b><span>${mejor ? `${ABREV_DIA[diaSemana(mejor.d)]} ${fechaBonita(mejor.d)}` : 'sin datos'}</span></div>
    <div class="kpi"><small>De aseguradoras</small><b>${dinero(aseg)}</b><span>${total ? Math.round(aseg / total * 100) : 0}% del total</span></div>`;

  $('#prod-leyenda').innerHTML = prodModo === 'generado'
    ? `<span><i style="background:${C_COBRADO}"></i>Cobrado</span><span><i style="background:${C_PEND}"></i>Pendiente</span>`
    : `<span>Lo que marcaste como cobrado cada día</span>`;

  // Gráfica de barras en SVG
  const W = 360, H = 190, PL = 34, PR = 4, PT = 8, PB = 28;
  const maxV = Math.max(...filas.map(f => f.total), 1);
  const paso = maxV <= 2000 ? 500 : maxV <= 5000 ? 1000 : maxV <= 12000 ? 2500 : maxV <= 30000 ? 5000 : 10000;
  const tope = Math.ceil(maxV / paso) * paso;
  const y = v => PT + (H - PT - PB) * (1 - v / tope);
  const n = filas.length, ancho = (W - PL - PR) / n, gap = n > 20 ? 2 : 6, bw = Math.max(3, ancho - gap);
  const r = Math.min(4, bw / 2);
  // Barra con esquinas superiores redondeadas, apoyada en la base.
  const barra = (x, y0, y1, col, redonda) => {
    const h = y0 - y1; if (h <= 0) return '';
    const rr = redonda ? Math.min(r, h) : 0;
    return `<path d="M${x},${y0} V${y1 + rr} Q${x},${y1} ${x + rr},${y1} H${x + bw - rr} Q${x + bw},${y1} ${x + bw},${y1 + rr} V${y0} Z" fill="${col}"/>`;
  };
  let svg = '';
  for (let v = 0; v <= tope; v += paso) {
    svg += `<line x1="${PL}" x2="${W - PR}" y1="${y(v)}" y2="${y(v)}" stroke="#334155" stroke-width="1"${v ? ' stroke-dasharray="2 4"' : ''}/>`;
    svg += `<text class="eje" x="${PL - 6}" y="${y(v) + 3}" text-anchor="end">${dineroCorto(v)}</text>`;
  }
  const cadaCuanto = n <= 10 ? 1 : n <= 20 ? 3 : 5;
  filas.forEach((f, i) => {
    const x = PL + i * ancho + (ancho - bw) / 2;
    const sel = prodDiaSel === f.d, dim = prodDiaSel && !sel;
    const y0 = y(0), yC = y(f.cobrado), yT = y(f.total);
    let marcas = '';
    if (prodModo === 'generado') {
      marcas += barra(x, y0, yC, C_COBRADO, !f.pendiente);
      if (f.pendiente) marcas += barra(x, f.cobrado ? yC - 2 : y0, yT, C_PEND, true); // 2px de separación entre segmentos
    } else marcas += barra(x, y0, yT, C_COBRADO, true);
    const titulo = `${ABREV_DIA[diaSemana(f.d)]} ${fechaBonita(f.d)}: ${dinero(f.total)}${f.n ? ` · ${f.n} estudio${f.n > 1 ? 's' : ''}` : ''}${prodModo === 'generado' && f.total ? ` (cobrado ${dinero(f.cobrado)}, pendiente ${dinero(f.pendiente)})` : ''}`;
    svg += `<g class="barra" data-dia="${f.d}" opacity="${dim ? .35 : 1}"><title>${esc(titulo)}</title>
      <rect x="${PL + i * ancho}" y="${PT}" width="${ancho}" height="${H - PT}" fill="transparent"/>${marcas}
      <rect x="${x}" y="${H - PB + 3}" width="${bw}" height="3" rx="1.5" fill="${COLOR_DIA[diaSemana(f.d)]}"/>
      ${sel ? `<rect x="${x - 1}" y="${yT - 3}" width="${bw + 2}" height="${y0 - yT + 4}" fill="none" stroke="#e2e8f0" stroke-width="1.5" rx="3"/>` : ''}
    </g>`;
    if (i % cadaCuanto === 0 || i === n - 1)
      svg += `<text class="eje" x="${x + bw / 2}" y="${H - 6}" text-anchor="middle">${n <= 10 ? ABREV_DIA[diaSemana(f.d)] + ' ' : ''}${+f.d.slice(8)}</text>`;
  });
  $('#prod-grafica').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Producción por día">${svg}</svg>`;

  // Detalle del día seleccionado
  const det = $('#prod-dia');
  if (!prodDiaSel || !porDia.has(prodDiaSel)) { det.innerHTML = ''; return; }
  const lista = base.filter(e => e[clave] === prodDiaSel);
  const f = filas.find(x => x.d === prodDiaSel);
  det.innerHTML = `<article class="grupo">
    <header><div><h3>${new Date(prodDiaSel + 'T12:00').toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long' })}</h3>
      <small>${lista.length} estudio${lista.length === 1 ? '' : 's'}${prodModo === 'generado' && f.total ? ` · cobrado ${dinero(f.cobrado)} · pendiente ${dinero(f.pendiente)}` : ''}</small></div>
      <div class="der"><strong>${dinero(f.total)}</strong></div></header>
    ${lista.length ? lista.map(e => `<div class="item" style="--dia:${COLOR_DIA[diaSemana(prodDiaSel)]}">
      <div class="info"><b>${esc(e.paciente || '—')}${esAseg(e) ? `<span class="chip">🛡 ${esc(e.aseguradora || 'Aseguradora')}</span>` : ''}</b>
        <span>${esc(e.estudio)}</span><small>${esc(hospitales.get(e.hospitalId)?.nombre || '')} · ${e.estatus === 'cobrado' ? 'cobrado' : 'pendiente'}</small></div>
      <div class="acc"><strong>${dinero(e.monto)}</strong></div></div>`).join('') : '<p class="vacio">Sin estudios ese día.</p>'}
  </article>`;
}

$('#prod-periodo').onchange = () => { prodDiaSel = null; renderProduccion(); };
$('#prod-modo').onclick = e => {
  const b = e.target.closest('button[data-modo]'); if (!b) return;
  prodModo = b.dataset.modo; prodDiaSel = null;
  document.querySelectorAll('#prod-modo button').forEach(x => x.classList.toggle('on', x === b));
  renderProduccion();
};
$('#prod-grafica').onclick = e => {
  const g = e.target.closest('g.barra'); if (!g) return;
  prodDiaSel = prodDiaSel === g.dataset.dia ? null : g.dataset.dia;
  renderProduccion();
  if (prodDiaSel) $('#prod-dia').scrollIntoView({ behavior: 'smooth', block: 'start' });
};

// ---------- 4. Ajustes
function opcionesContacto(sel) {
  return '<option value="">— sin definir —</option>'
    + [...contactos.values()].sort(porNombre)
      .map(c => `<option value="${c.id}"${c.id === sel ? ' selected' : ''}>${esc(c.nombre)}</option>`).join('');
}

function renderAjustes() {
  const hs = [...hospitales.values()].sort((a, b) => (!!a.archivado - !!b.archivado) || porNombre(a, b));
  $('#lista-hosp').innerHTML = hs.map(h => `<div class="fila${h.archivado ? ' arch' : ''}">
    <div class="info"><b>${esc(h.nombre)}</b>
      <small>${h.alias?.length ? 'También: ' + esc(h.alias.join(', ')) : 'Sin otros nombres'}</small>
      <small>Paga: <select data-act="cobrador" data-id="${h.id}">${opcionesContacto(h.cobradorId)}</select></small></div>
    <div class="acc">
      <button class="sec" data-act="renombrar" data-id="${h.id}">✎</button>
      <button class="sec" data-act="alias" data-id="${h.id}">Alias</button>
      <button class="sec" data-act="archivar" data-id="${h.id}">${h.archivado ? 'Restaurar' : 'Archivar'}</button>
    </div></div>`).join('') || '<p class="vacio">Agrega tu primer hospital.</p>';

  const selNuevo = $('#nuevo-hosp-cobrador');
  const previo = selNuevo.value;
  selNuevo.innerHTML = opcionesContacto(previo);

  $('#lista-contactos').innerHTML = [...contactos.values()].sort(porNombre).map(c => `<div class="fila">
    <div class="info"><b>${esc(c.nombre)}</b><small>${esc(c.telefono || 'sin teléfono')}</small></div>
    <div class="acc">${c.telefono ? botonLlamar(c.telefono, c.nombre) : ''}
      <button class="sec" data-act="editar-contacto" data-id="${c.id}">✎</button></div>
  </div>`).join('') || '<p class="vacio">Sin contactos todavía.</p>';
}

$('#lista-hosp').onchange = e => {
  const s = e.target.closest('select[data-act="cobrador"]');
  if (s) actualizar('hospitales', s.dataset.id, { cobradorId: s.value || null });
};
$('#lista-hosp').onclick = e => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const h = hospitales.get(b.dataset.id);
  if (b.dataset.act === 'renombrar') {
    const n = prompt('Nombre del hospital', h.nombre);
    if (n?.trim()) actualizar('hospitales', h.id, { nombre: n.trim() });
  }
  if (b.dataset.act === 'alias') {
    const a = prompt('Otros nombres, separados por coma', (h.alias || []).join(', '));
    if (a !== null) actualizar('hospitales', h.id, { alias: a.split(',').map(x => x.trim()).filter(Boolean) });
  }
  if (b.dataset.act === 'archivar') actualizar('hospitales', h.id, { archivado: !h.archivado });
};
$('#lista-contactos').onclick = e => {
  const b = e.target.closest('button[data-act="editar-contacto"]');
  if (!b) return;
  const c = contactos.get(b.dataset.id);
  const n = prompt('Nombre', c.nombre);
  if (n === null) return;
  const t = prompt('Teléfono', c.telefono || '');
  if (t === null) return;
  actualizar('contactos', c.id, { nombre: n.trim() || c.nombre, telefono: normTel(t) });
};

$('#form-hosp').onsubmit = e => {
  e.preventDefault();
  const f = e.target;
  crear('hospitales', {
    nombre: f.nombre.value.trim(),
    alias: f.alias.value.split(',').map(x => x.trim()).filter(Boolean),
    cobradorId: f.cobrador.value || null,
    archivado: false,
    creado: serverTimestamp()
  });
  f.reset();
};
$('#form-contacto').onsubmit = e => {
  e.preventDefault();
  const f = e.target;
  crear('contactos', { nombre: f.nombre.value.trim(), telefono: normTel(f.telefono.value), creado: serverTimestamp() });
  f.reset();
};
