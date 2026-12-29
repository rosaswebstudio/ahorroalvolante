// Descarga del listado nacional de gasolineras, con dos fuentes oficiales del Ministerio.
// Solo para Node (build y scripts/historico.mjs): no importar desde el navegador.
//
// Por que hay dos: el 02-12-2026 el Ministerio dejo de servir la API en
// sedeaplicaciones.minetur.gob.es (503) y la movio a energia.serviciosmin.gob.es. El
// dominio nuevo responde desde una conexion domestica, pero no contesta a los servidores
// en la nube, que es donde corren GitHub Actions y Vercel. El fichero horario del Geoportal
// trae las mismas estaciones y precios y si es accesible desde alli.
import { API_BASE, PROVINCIAS, slugify } from './gasolineras.js';
import { MUNICIPIOS } from '../data/municipios.js';

export const URL_GEOPORTAL = 'https://geoportalgasolineras.es/resources/files/preciosEESS_es.xls';

// El listado real ronda las 11.500 estaciones: por debajo de esto, la respuesta esta cortada.
const MIN_ESTACIONES = 5000;

// Cabecera del Excel (normalizada con slugify) -> campo equivalente de la API. Se busca por
// nombre y no por posicion para que una columna nueva no descoloque los precios.
const COLUMNAS = {
  provincia: 'Provincia',
  municipio: 'Municipio',
  localidad: 'Localidad',
  direccion: 'Dirección',
  longitud: 'Longitud (WGS84)',
  latitud: 'Latitud',
  rotulo: 'Rótulo',
  horario: 'Horario',
  'precio-gasolina-95-e5': 'Precio Gasolina 95 E5',
  'precio-gasoleo-a': 'Precio Gasoleo A',
  'precio-gasolina-98-e5': 'Precio Gasolina 98 E5',
  'precio-gasoleo-premium': 'Precio Gasoleo Premium',
  'precio-gases-licuados-del-petroleo': 'Precio Gases licuados del petróleo',
};

// Provincias cuyo nombre en el Excel no coincide con el que usa la web.
const ALIAS_PROVINCIA = {
  'balears-illes': '07',
  'castellon-castello': '12',
  'coruna-a': '15',
  'rioja-la': '26',
  'palmas-las': '35',
  'santa-cruz-de-tenerife': '38',
  'valencia-valencia': '46',
};
const ID_PROVINCIA = new Map([
  ...PROVINCIAS.map((p) => [slugify(p.nombre), p.id]),
  ...Object.entries(ALIAS_PROVINCIA),
]);

// El Excel trae los municipios en mayusculas. src/data/municipios.js guarda como los escribe
// la API; si aparece uno nuevo, se capitaliza a mano.
const NOMBRES = new Map(
  Object.entries(MUNICIPIOS).map(([id, xs]) => [id, new Map(xs.map((n) => [slugify(n), n]))])
);
const MINUSCULAS = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'y', 'i', 'd', 'les', 'dels']);
const capitalizar = (s) =>
  s.toLowerCase().replace(/\p{L}+/gu, (p, i) =>
    i > 0 && s[i - 1] !== '(' && MINUSCULAS.has(p) ? p : p[0].toUpperCase() + p.slice(1)
  );

/** Convierte las filas del Excel del Geoportal en registros con el formato de la API. */
export function filasAEstaciones(filas) {
  const iCab = filas.findIndex((f) => slugify(f?.[0]) === 'provincia');
  if (iCab < 0) throw new Error('el Excel del Geoportal no tiene la cabecera esperada');
  const cabecera = filas[iCab].map((c) => slugify(c ?? ''));
  const indices = Object.entries(COLUMNAS).map(([col, campo]) => {
    const i = cabecera.indexOf(col);
    if (i < 0) throw new Error(`falta la columna "${campo}" en el Excel del Geoportal`);
    return [campo, i];
  });

  const estaciones = [];
  for (const fila of filas.slice(iCab + 1)) {
    if (!fila?.[0]) continue;
    const e = Object.fromEntries(indices.map(([campo, i]) => [campo, String(fila[i] ?? '').trim()]));
    const idProv = ID_PROVINCIA.get(slugify(e.Provincia));
    if (!idProv) throw new Error(`provincia desconocida en el Excel: "${e.Provincia}"`);
    const slugMuni = slugify(e.Municipio);
    e.IDProvincia = idProv;
    e.IDMunicipio = slugMuni; // el Excel no trae el id; el slug sirve para agrupar igual
    e.Municipio = NOMBRES.get(idProv)?.get(slugMuni) ?? capitalizar(e.Municipio);
    estaciones.push(e);
  }
  return estaciones;
}

async function desdeApi() {
  const res = await fetch(`${API_BASE}/EstacionesTerrestres/`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const json = await res.json();
  return { fecha: json.Fecha || '', estaciones: json.ListaEESSPrecio || [] };
}

async function desdeGeoportal() {
  const res = await fetch(URL_GEOPORTAL, { signal: AbortSignal.timeout(90_000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const XLSX = await import('xlsx');
  const libro = XLSX.read(new Uint8Array(await res.arrayBuffer()), { type: 'array' });
  const filas = XLSX.utils.sheet_to_json(libro.Sheets[libro.SheetNames[0]], {
    header: 1,
    raw: true,
    defval: null,
  });
  const fecha = String(filas.find((f) => slugify(f?.[0]) === 'fecha')?.find((c, i) => i > 0 && c) ?? '');
  return { fecha, estaciones: filasAEstaciones(filas) };
}

const FUENTES = [
  { nombre: 'API del Ministerio', intentos: 1, descargar: desdeApi },
  { nombre: 'Geoportal (Excel)', intentos: 3, descargar: desdeGeoportal },
];

/** Listado nacional de la primera fuente que responda completa: { fecha, estaciones, fuente }. */
export async function descargarNacional() {
  const errores = [];
  for (const { nombre, intentos, descargar } of FUENTES) {
    for (let intento = 1; intento <= intentos; intento++) {
      try {
        const datos = await descargar();
        if (datos.estaciones.length < MIN_ESTACIONES) {
          throw new Error(`respuesta incompleta (${datos.estaciones.length})`);
        }
        console.log(`[precios] ${nombre}: ${datos.estaciones.length} estaciones, ${datos.fecha}`);
        return { ...datos, fuente: nombre };
      } catch (err) {
        const causa = err.cause?.code ? ` (${err.cause.code})` : '';
        errores.push(`${nombre}: ${err.message}${causa}`);
        console.warn(`[precios] ${errores.at(-1)}`);
        if (intento < intentos) await new Promise((r) => setTimeout(r, 2000 * intento));
      }
    }
  }
  throw new Error('No se pudieron descargar los precios del Ministerio. ' + errores.join(' | '));
}
