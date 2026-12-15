// Servidor de Las estrellas de Artigas.
// Guarda los nombres en Upstash Redis (se conecta desde la pestaña Storage de Vercel)
// y revisa el usuario y la contraseña del admin, que viven en las variables
// de entorno ADMIN_USER y ADMIN_PASS, nunca en la página.
import crypto from 'node:crypto';

const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const ADMIN_USER = process.env.ADMIN_USER || '';
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const MAX_NOMBRES = 5000;

async function redis(...cmds) {
  const res = await fetch(URL_ + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds),
  });
  if (!res.ok) throw new Error('redis ' + res.status);
  const out = await res.json();
  return out.map(r => { if (r.error) throw new Error(r.error); return r.result; });
}

async function estado() {
  const [flat, c] = await redis(['HGETALL', 'nombres'], ['GET', 'constelacion']);
  const nombres = {};
  for (let i = 0; i < (flat || []).length; i += 2) {
    try { nombres[flat[i]] = JSON.parse(flat[i + 1]); } catch (e) {}
  }
  let constelacion = null;
  try { constelacion = c ? JSON.parse(c) : null; } catch (e) {}
  return { nombres, constelacion };
}

const uidDe = secreto => crypto.createHash('sha256').update(secreto).digest('hex').slice(0, 24);
const tokenAdmin = () => crypto.createHmac('sha256', ADMIN_PASS).update('admin:' + ADMIN_USER).digest('hex');
function igual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const esAdmin = t => !!ADMIN_USER && !!ADMIN_PASS && typeof t === 'string' && igual(t, tokenAdmin());

const ESTRELLA = /^-?\d{1,7}_-?\d{1,7}_\d{1,2}$/;
const SECRETO = /^[0-9a-f]{48}$/;
function limpiarNombre(n) {
  return String(n || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const send = (code, obj) => res.status(code).json(obj);
  if (!URL_ || !TOKEN) return send(500, { error: 'Falta conectar la base de datos en Vercel (Storage → Upstash Redis).' });

  try {
    if (req.method === 'GET') return send(200, { state: await estado() });
    if (req.method !== 'POST') return send(405, { error: 'Método no permitido.' });

    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
    body = body || {};
    const accion = body.accion;

    if (accion === 'login') {
      await new Promise(r => setTimeout(r, 400)); // frena a quien intente adivinar
      if (!ADMIN_USER || !ADMIN_PASS) return send(500, { error: 'Falta configurar ADMIN_USER y ADMIN_PASS en Vercel.' });
      if (igual(String(body.usuario || ''), ADMIN_USER) && igual(String(body.clave || ''), ADMIN_PASS)) return send(200, { token: tokenAdmin() });
      return send(401, { error: 'Usuario o contraseña incorrectos.' });
    }
    if (accion === 'verificar') return send(200, { ok: esAdmin(body.token) });

    if (accion === 'nombrar') {
      if (!SECRETO.test(body.secreto || '')) return send(400, { error: 'Pedido inválido.' });
      if (!ESTRELLA.test(body.estrella || '')) return send(400, { error: 'Esa estrella no existe.' });
      const nombre = limpiarNombre(body.nombre);
      if (!nombre) return send(400, { error: 'Escribí un nombre.' });
      const uid = uidDe(body.secreto);
      const [prevRaw, total] = await redis(['HGET', 'nombres', uid], ['HLEN', 'nombres']);
      let prev = null; try { prev = prevRaw ? JSON.parse(prevRaw) : null; } catch (e) {}
      if (!prev && total >= MAX_NOMBRES) return send(409, { error: 'El cielo está lleno por ahora.' });
      // reserva la estrella solo si nadie la tiene
      const [libre, dueno] = await redis(['HSETNX', 'duenos', body.estrella, uid], ['HGET', 'duenos', body.estrella]);
      if (!libre && dueno !== uid) return send(409, { error: 'Esa estrella ya tiene nombre. Elegí otra.', state: await estado() });
      const cmds = [];
      if (prev && prev.estrella && prev.estrella !== body.estrella) {
        const [d] = await redis(['HGET', 'duenos', prev.estrella]);
        if (d === uid) cmds.push(['HDEL', 'duenos', prev.estrella]);
      }
      const creada = prev && prev.estrella === body.estrella && prev.creada ? prev.creada : Date.now();
      cmds.push(['HSET', 'nombres', uid, JSON.stringify({ estrella: body.estrella, nombre, creada })]);
      await redis(...cmds);
      return send(200, { state: await estado() });
    }

    if (accion === 'nombrar-admin') {
      if (!esAdmin(body.token)) return send(401, { error: 'Necesitás entrar como admin.' });
      if (!ESTRELLA.test(body.estrella || '')) return send(400, { error: 'Esa estrella no existe.' });
      const nombre = limpiarNombre(body.nombre);
      if (!nombre) return send(400, { error: 'Escribí un nombre.' });
      const [dueno, total] = await redis(['HGET', 'duenos', body.estrella], ['HLEN', 'nombres']);
      const uid = dueno && dueno.startsWith('adm_') ? dueno : 'adm_' + body.estrella;
      let creada = Date.now();
      if (dueno) {
        // el admin puede renombrar cualquier estrella, también las de los visitantes
        const [raw] = await redis(['HGET', 'nombres', dueno]);
        let d = null; try { d = raw ? JSON.parse(raw) : null; } catch (e) {}
        if (d && d.creada) creada = d.creada;
        await redis(['HSET', 'nombres', dueno, JSON.stringify({ estrella: body.estrella, nombre, creada })]);
        return send(200, { state: await estado() });
      }
      if (total >= MAX_NOMBRES) return send(409, { error: 'El cielo está lleno por ahora.' });
      const [libre] = await redis(['HSETNX', 'duenos', body.estrella, uid]);
      if (!libre) return send(409, { error: 'Esa estrella se acaba de nombrar. Elegí otra.', state: await estado() });
      await redis(['HSET', 'nombres', uid, JSON.stringify({ estrella: body.estrella, nombre, creada })]);
      return send(200, { state: await estado() });
    }

    if (accion === 'liberar' || accion === 'quitar') {
      let uid;
      if (accion === 'liberar') {
        if (!SECRETO.test(body.secreto || '')) return send(400, { error: 'Pedido inválido.' });
        uid = uidDe(body.secreto);
      } else {
        if (!esAdmin(body.token)) return send(401, { error: 'Necesitás entrar como admin.' });
        uid = String(body.uid || '').slice(0, 40);
      }
      const [raw] = await redis(['HGET', 'nombres', uid]);
      let d = null; try { d = raw ? JSON.parse(raw) : null; } catch (e) {}
      const cmds = [['HDEL', 'nombres', uid]];
      if (d && d.estrella) {
        const [dueno] = await redis(['HGET', 'duenos', d.estrella]);
        if (dueno === uid) cmds.push(['HDEL', 'duenos', d.estrella]);
      }
      await redis(...cmds);
      return send(200, { state: await estado() });
    }

    if (accion === 'constelacion' || accion === 'borrar-constelacion') {
      if (!esAdmin(body.token)) return send(401, { error: 'Necesitás entrar como admin.' });
      if (accion === 'borrar-constelacion') {
        await redis(['DEL', 'constelacion']);
        return send(200, { state: await estado() });
      }
      const { nombres } = await estado();
      const orden = [...new Set(Object.values(nombres).map(n => n.estrella))];
      if (orden.length < 2) return send(400, { error: 'Hacen falta por lo menos dos estrellas con nombre.' });
      for (let i = orden.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [orden[i], orden[j]] = [orden[j], orden[i]]; }
      await redis(['SET', 'constelacion', JSON.stringify({ orden, creada: Date.now() })]);
      return send(200, { state: await estado() });
    }

    return send(400, { error: 'Acción desconocida.' });
  } catch (e) {
    return send(500, { error: 'El servidor no respondió bien. Probá de nuevo en un momento.' });
  }
}
