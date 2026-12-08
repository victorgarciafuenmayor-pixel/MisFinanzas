import { initializeApp } from 'firebase/app';
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, signOut, sendEmailVerification, sendPasswordResetEmail,
} from 'firebase/auth';
import {
  getFirestore, doc, getDocFromServer, setDoc, onSnapshot, runTransaction,
} from 'firebase/firestore';
import { firebaseConfig } from './firebase-config.js';
import { sharedData, hasFinancialData, receiptIds, canReplaceLocal, mergeIndependent } from './sync-core.js';

const LINK_KEY = 'vef.sync.link.v1';
const SIZE_LIMIT = 900_000; // Leave room below Firestore's per-document limit.
const PHOTO_CHUNK = 200_000;
const app = firebaseConfig?.projectId ? initializeApp(firebaseConfig) : null;
const auth = app && getAuth(app);
const db = app && getFirestore(app);

export function createSync({ getState, replaceState, getReceipt, putReceipt, onStatus }) {
  let user = null;
  let link = readLink();
  let busy = false;
  let pendingRemote = null;
  let timer = null;
  let unsubscribe = null;
  let authReady = false;
  let status = app ? 'Sesión no iniciada' : 'Configuración de nube pendiente';
  const update = (message) => { status = message; onStatus?.(); };
  const cloudRef = () => doc(db, 'users', user.uid, 'private', 'state');
  const photoRef = (id) => doc(db, 'users', user.uid, 'receipts', id);
  const chunkRef = (id, i) => doc(db, 'users', user.uid, 'receipts', id, 'chunks', String(i));
  const current = () => sharedData(getState());
  const linked = () => !!(user && link?.uid === user.uid);
  const locked = () => !!link && !linked();

  function readLink() {
    try {
      const value = JSON.parse(localStorage.getItem(LINK_KEY));
      return value?.uid && typeof value.baseline === 'object' ? value : null;
    } catch { return null; }
  }
  function saveLink(next) {
    const json = JSON.stringify(next);
    localStorage.setItem(LINK_KEY, json);
    link = JSON.parse(json); // A later in-place edit must never modify the baseline.
    onStatus?.();
  }

  async function uploadPhotos(data, previously = []) {
    for (const id of receiptIds(data)) {
      if (previously.includes(id)) continue;
      const blob = await getReceipt(id);
      if (!blob) throw new Error('Falta una captura local. Restaura un respaldo antes de sincronizar.');
      if (blob.type !== 'image/jpeg' || blob.size > 3_000_000) throw new Error('La captura excede el límite de sincronización.');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
      const encoded = btoa(binary);
      const count = Math.ceil(encoded.length / PHOTO_CHUNK);
      for (let i = 0; i < count; i++) await setDoc(chunkRef(id, i), { data: encoded.slice(i * PHOTO_CHUNK, (i + 1) * PHOTO_CHUNK) });
      await setDoc(photoRef(id), { count, mime: 'image/jpeg' });
    }
  }
  async function downloadPhotos(data) {
    const photos = [];
    for (const id of receiptIds(data)) {
      const local = await getReceipt(id);
      if (local) continue;
      const meta = (await getDocFromServer(photoRef(id))).data();
      if (!meta || !Number.isInteger(meta.count) || meta.count < 1 || meta.count > 21 || meta.mime !== 'image/jpeg') throw new Error('Captura remota inválida.');
      let encoded = '';
      for (let i = 0; i < meta.count; i++) {
        const chunk = (await getDocFromServer(chunkRef(id, i))).data();
        if (typeof chunk?.data !== 'string' || chunk.data.length > PHOTO_CHUNK) throw new Error('Falta un fragmento de la captura.');
        encoded += chunk.data;
      }
      const blob = new Blob([Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))], { type: meta.mime });
      photos.push({ id, blob });
    }
    for (const { id, blob } of photos) await putReceipt(id, blob);
  }
  async function fetchCloud() {
    const snap = await getDocFromServer(cloudRef());
    return snap.exists() ? snap.data() : null;
  }
  async function linkingStep(description, work) {
    try { return await work(); }
    catch (error) {
      if (error?.code) {
        throw new Error(`Firebase rechazó ${description} (${error.code}). No se cambiaron tus datos locales.`);
      }
      throw error;
    }
  }
  function listen() {
    unsubscribe?.();
    unsubscribe = onSnapshot(cloudRef(), (snap) => {
      if (!linked() || !snap.exists() || snap.metadata.fromCache) return;
      const remote = snap.data();
      if (remote.version === link.version) return;
      if (busy) { pendingRemote = remote; return; }
      if (!canReplaceLocal(getState(), remote.data, link.baseline)) {
        update('Conflicto: hay cambios diferentes en este dispositivo y en la nube.');
        return;
      }
      void pull(remote).catch(() => update('No se pudieron descargar los cambios. Se reintentará.'));
    }, () => update('Sin conexión. Tus datos siguen en este dispositivo.'));
  }
  function resumePendingRemote() {
    const remote = pendingRemote;
    pendingRemote = null;
    if (!remote || !linked() || remote.version === link.version) return;
    if (!canReplaceLocal(getState(), remote.data, link.baseline)) {
      update('Conflicto: hay cambios diferentes en este dispositivo y en la nube.');
      return;
    }
    void pull(remote).catch(() => update('No se pudieron descargar los cambios. Se reintentaran.'));
  }
  async function pull(remote, confirmed = false) {
    if (!linked() || busy) return;
    busy = true;
    try {
      await downloadPhotos(remote.data);
      if (!confirmed && !canReplaceLocal(getState(), remote.data, link.baseline)) {
        update('Conflicto: hay cambios diferentes en este dispositivo y en la nube.');
        return;
      }
      await replaceState(remote.data);
      saveLink({ uid: user.uid, version: remote.version, baseline: remote.data });
      update('Sincronizado');
    } finally { busy = false; resumePendingRemote(); }
  }
  async function push() {
    if (!linked() || busy) return;
    if (!navigator.onLine) { update('Sin conexión. Cambios pendientes en este dispositivo.'); return; }
    const data = current();
    if (JSON.stringify(data) === JSON.stringify(link.baseline)) return;
    if (new TextEncoder().encode(JSON.stringify(data)).length > SIZE_LIMIT) {
      update('Los datos superan el límite de esta versión de sincronización.');
      return;
    }
    busy = true;
    try {
      // Never overwrite another device's version, even after offline editing.
      const latest = await fetchCloud();
      if (!latest || latest.version !== link.version) {
        update('Conflicto: hay cambios diferentes en este dispositivo y en la nube.');
        return;
      }
      await uploadPhotos(data, receiptIds(link.baseline));
      const nextVersion = crypto.randomUUID();
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(cloudRef());
        if (!snap.exists() || snap.data().version !== link.version) throw new Error('conflict');
        tx.set(cloudRef(), { version: nextVersion, data, updatedAt: Date.now() });
      });
      saveLink({ uid: user.uid, version: nextVersion, baseline: data });
      update('Sincronizado');
    } catch (err) {
      update(err.message === 'conflict' ? 'Conflicto: hay cambios diferentes en este dispositivo y en la nube.' : 'Pendiente de sincronizar. Se reintentará al conectar.');
    } finally {
      busy = false;
      resumePendingRemote();
      if (linked() && status === 'Sincronizado' && JSON.stringify(current()) !== JSON.stringify(link.baseline)) changed();
    }
  }
  function changed() {
    if (!linked()) return;
    clearTimeout(timer);
    timer = setTimeout(() => void push(), 700);
  }
  async function connect(mergeExisting = false) {
    if (!app || !user) throw new Error('Inicia sesión primero.');
    await user.reload();
    if (!user.emailVerified) throw new Error('Verifica tu correo antes de vincular los datos.');
    const token = await user.getIdTokenResult(true);
    if (token.claims.email_verified !== true) {
      throw new Error('La sesión todavía no refleja el correo verificado. Cierra sesión y vuelve a entrar.');
    }
    if (link && link.uid !== user.uid) throw new Error('Este dispositivo ya está vinculado a otra cuenta. Usa esa cuenta para proteger sus datos.');
    const remote = await linkingStep('la lectura de tu espacio privado', () => fetchCloud());
    const data = current();
    if (!remote) {
      await linkingStep('la subida de una captura', () => uploadPhotos(data));
      if (JSON.stringify(current()) !== JSON.stringify(data)) throw new Error('Hubo cambios mientras se vinculaba. Inténtalo de nuevo.');
      const version = crypto.randomUUID();
      await linkingStep('la creación del estado privado', () => runTransaction(db, async (tx) => {
        const snap = await tx.get(cloudRef());
        if (snap.exists()) throw new Error('La nube cambió. Revisa antes de vincular.');
        tx.set(cloudRef(), { version, data, updatedAt: Date.now() });
      }));
      saveLink({ uid: user.uid, version, baseline: data });
    } else if (hasFinancialData(data)) {
      if (!mergeExisting) throw new Error('Este dispositivo ya tiene registros. Haz un respaldo antes de combinar los datos.');
      const merged = mergeIndependent(remote.data, data);
      if (new TextEncoder().encode(JSON.stringify(merged)).length > SIZE_LIMIT) throw new Error('Los datos combinados superan el límite de sincronización.');
      await linkingStep('la subida de una captura', () => uploadPhotos(merged, receiptIds(remote.data)));
      const version = crypto.randomUUID();
      await linkingStep('la combinación en tu espacio privado', () => runTransaction(db, async (tx) => {
        const snap = await tx.get(cloudRef());
        if (!snap.exists() || snap.data().version !== remote.version) throw new Error('La nube cambió durante la combinación. Inténtalo de nuevo.');
        tx.set(cloudRef(), { version, data: merged, updatedAt: Date.now() });
      }));
      await linkingStep('la descarga de una captura', () => downloadPhotos(merged));
      await replaceState(merged);
      saveLink({ uid: user.uid, version, baseline: merged });
    } else {
      await linkingStep('la descarga de una captura', () => downloadPhotos(remote.data));
      await replaceState(remote.data);
      saveLink({ uid: user.uid, version: remote.version, baseline: remote.data });
    }
    listen();
    update('Sincronizado');
  }
  async function resolveByCloud() {
    if (!linked()) throw new Error('Inicia sesión con la cuenta vinculada.');
    const remote = await fetchCloud();
    if (!remote) throw new Error('No hay datos en la nube.');
    await pull(remote, true);
  }
  async function login(email, password, create = false) {
    if (!auth) throw new Error('La sincronización aún no está configurada.');
    if (create && password.length < 12) throw new Error('La contraseña debe tener al menos 12 caracteres.');
    const result = create
      ? await createUserWithEmailAndPassword(auth, email, password)
      : await signInWithEmailAndPassword(auth, email, password);
    user = result.user;
    if (create) await sendEmailVerification(user);
    if (link && link.uid !== user.uid) { await signOut(auth); throw new Error('Esta instalación está vinculada a otra cuenta.'); }
    if (linked()) { listen(); void push(); }
    update(!user.emailVerified ? 'Revisa tu correo y verifica la cuenta antes de vincular.' : linked() ? 'Sincronizado' : 'Sesión iniciada. Vincula este dispositivo.');
  }
  async function verify() {
    if (!user) throw new Error('Inicia sesión primero.');
    await user.reload();
    await user.getIdToken(true);
    if (!user.emailVerified) throw new Error('El correo todavía no aparece verificado. Abre el enlace que te enviaron.');
    update('Correo verificado. Ya puedes vincular este dispositivo.');
  }
  async function resendVerification() {
    if (!user) throw new Error('Inicia sesión primero.');
    await sendEmailVerification(user);
    update('Enviamos otro enlace de verificación a tu correo.');
  }
  async function resetPassword(email) {
    if (!auth || !email) throw new Error('Escribe tu correo para recuperar la contraseña.');
    await sendPasswordResetEmail(auth, email);
  }
  async function logout() {
    if (!auth) return;
    unsubscribe?.(); unsubscribe = null;
    pendingRemote = null;
    await signOut(auth);
    user = null;
    update('Sesión cerrada. Los datos de este dispositivo siguen guardados y bloqueados.');
  }
  if (auth) onAuthStateChanged(auth, (next) => {
    user = next;
    authReady = true;
    if (linked()) { listen(); update('Sincronizado'); void push(); }
    else update(next ? 'Sesión iniciada. Vincula este dispositivo.' : 'Sesión no iniciada');
  });
  window.addEventListener('online', () => { if (linked()) void push(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && linked()) void push(); });
  return {
    available: !!app, get status() { return status; }, get email() { return user?.email || ''; },
    get authReady() { return authReady; },
    get linked() { return linked(); }, get locked() { return locked(); },
    get signedIn() { return !!user; }, get hasLink() { return !!link; },
    changed, login, connect, logout, resolveByCloud, verify, resendVerification, resetPassword,
  };
}
