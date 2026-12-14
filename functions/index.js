// Mail de saldos de Modelar Moldes: lunes y jueves a las 8:00 (hora de Buenos Aires).
// Lee "clientes" y "pedidos" de Firestore y calcula los saldos igual que la app
// (Clientes > Seguimiento): saldo = total en pesos - cobrado, sin pedidos anulados.

const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const nodemailer = require("nodemailer");

admin.initializeApp();

// Se cargan con "firebase functions:secrets:set" (ver los pasos). Nunca van en el código.
const GMAIL_USER = defineSecret("GMAIL_USER");                 // tu Gmail, manda y recibe el mail
const GMAIL_APP_PASSWORD = defineSecret("GMAIL_APP_PASSWORD"); // contraseña de aplicación de Google

const ASUNTO = "Saldos Modelar Moldes";
const ZONA = "America/Argentina/Buenos_Aires";

// ── Las mismas cuentas que hace la app ──
const pedTotalARS = (p) => (p.totalARS != null ? p.totalARS : p.total || 0);
const pedCobrado = (p) => p.cobradoARS || 0;
const pedSaldo = (p) => Math.max(0, Math.round(pedTotalARS(p) - pedCobrado(p)));
const norm = (s) => String(s || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim().replace(/\s+/g, " ");
const remitoNum = (n) => "0001-" + String(n || 0).padStart(8, "0");
const money = (n) => "$" + Math.round(n || 0).toLocaleString("es-AR");
const fmtFecha = (iso) => (iso ? iso.slice(8, 10) + "/" + iso.slice(5, 7) + "/" + iso.slice(0, 4) : "—");
const dias = (desde, hasta) => Math.round((Date.parse(hasta) - Date.parse(desde)) / 86400000);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function hoyBA() {
  // Fecha de hoy en Buenos Aires, como AAAA-MM-DD
  return new Intl.DateTimeFormat("en-CA", { timeZone: ZONA }).format(new Date());
}

// clientes y pedidos: arrays de { id, ...datos }. Devuelve el resumen ya calculado.
function armarResumen(clientes, pedidos, hoyIso) {
  const porId = new Map(clientes.map((c) => [c.id, c]));
  const porNombre = new Map();
  clientes.forEach((c) => [c.nombre, c.razon].forEach((n) => { if (n) porNombre.set(norm(n), c.id); }));

  const conCliente = new Map(); // clienteId -> datos
  const sinCliente = [];        // pedidos con saldo cuyo cliente no está en "Clientes"

  pedidos
    .filter((p) => p.estado !== "anulado" && p.fecha)
    .forEach((p) => {
      const cli = porId.get(p.clienteId) || porId.get(porNombre.get(norm(p.cliente)));
      const saldo = pedSaldo(p);
      if (!cli) {
        if (saldo > 0) sinCliente.push({ nombre: p.cliente || "Sin nombre", saldo, fecha: p.fecha, remito: remitoNum(p.numero) });
        return;
      }
      if (!conCliente.has(cli.id)) {
        conCliente.set(cli.id, { nombre: cli.nombre || cli.razon || "Sin nombre", tel: cli.tel || "", saldo: 0, impagos: [], ultimoPago: null });
      }
      const d = conCliente.get(cli.id);
      if (p.cobradoFecha && pedCobrado(p) > 0 && (!d.ultimoPago || p.cobradoFecha > d.ultimoPago)) d.ultimoPago = p.cobradoFecha;
      if (saldo > 0) {
        d.saldo += saldo;
        d.impagos.push({ fecha: p.fecha, remito: remitoNum(p.numero), saldo });
      }
    });

  const filas = [...conCliente.values()]
    .filter((d) => d.saldo > 0)
    .map((d) => {
      d.impagos.sort((a, b) => a.fecha.localeCompare(b.fecha));
      d.masViejo = d.impagos[0].fecha;
      d.diasMasViejo = dias(d.masViejo, hoyIso);
      return d;
    })
    // Primero el que más debe; si deben lo mismo, el remito más viejo primero
    .sort((a, b) => b.saldo - a.saldo || a.masViejo.localeCompare(b.masViejo));

  sinCliente.sort((a, b) => b.saldo - a.saldo);
  const total = filas.reduce((a, d) => a + d.saldo, 0);
  return { hoyIso, total, filas, sinCliente };
}

function armarMail(r) {
  const td = 'style="padding:6px 10px;border-bottom:1px solid #ddd"';
  const tdR = 'style="padding:6px 10px;border-bottom:1px solid #ddd;text-align:right"';
  const th = 'style="padding:6px 10px;text-align:left;background:#f2f2f2"';

  const filasHtml = r.filas.map((d) => `
    <tr>
      <td ${td}>${esc(d.nombre)}</td>
      <td ${tdR}><b>${money(d.saldo)}</b></td>
      <td ${td}>${fmtFecha(d.masViejo)} (${d.diasMasViejo} días)</td>
      <td ${td}>${d.ultimoPago ? fmtFecha(d.ultimoPago) : "sin pagos"}</td>
      <td ${td}>${d.impagos.length}</td>
    </tr>`).join("");

  const sinHtml = r.sinCliente.length
    ? `<p style="margin-top:20px"><b>Pedidos con saldo de clientes que no están en Clientes</b> (la app no los suma en "Por cobrar"):</p>
       <ul>${r.sinCliente.map((x) => `<li>${esc(x.nombre)}: ${money(x.saldo)}, remito ${x.remito} del ${fmtFecha(x.fecha)}</li>`).join("")}</ul>`
    : "";

  const html = `
  <div style="font-family:Arial,sans-serif;font-size:14px;color:#222">
    <p>Saldos al ${fmtFecha(r.hoyIso)}.</p>
    <p style="font-size:16px"><b>Por cobrar: ${money(r.total)}</b>, ${r.filas.length} ${r.filas.length === 1 ? "cliente" : "clientes"}.</p>
    <table style="border-collapse:collapse">
      <tr><th ${th}>Cliente</th><th ${th}>Saldo</th><th ${th}>Remito impago más viejo</th><th ${th}>Último pago</th><th ${th}>Remitos impagos</th></tr>
      ${filasHtml || `<tr><td ${td} colspan="5">Nadie debe nada.</td></tr>`}
    </table>
    ${sinHtml}
  </div>`;

  // Versión en texto: una línea por remito impago, fácil de leer para Claude
  const texto = [
    `Saldos al ${fmtFecha(r.hoyIso)}`,
    `Por cobrar: ${money(r.total)}, ${r.filas.length} clientes`,
    "",
    ...r.filas.flatMap((d) => [
      `${d.nombre} | saldo ${money(d.saldo)} | más viejo ${fmtFecha(d.masViejo)} (${d.diasMasViejo} días) | último pago ${d.ultimoPago ? fmtFecha(d.ultimoPago) : "sin pagos"}`,
      ...d.impagos.map((x) => `   - remito ${x.remito} del ${fmtFecha(x.fecha)}: ${money(x.saldo)}`),
    ]),
    ...(r.sinCliente.length
      ? ["", "Con saldo pero sin cliente cargado:", ...r.sinCliente.map((x) => `${x.nombre} | ${money(x.saldo)} | remito ${x.remito} del ${fmtFecha(x.fecha)}`)]
      : []),
  ].join("\n");

  return { html, texto };
}

exports.mailSaldos = onSchedule(
  {
    schedule: "0 8 * * 1,4", // lunes (1) y jueves (4) a las 8:00
    timeZone: ZONA,
    secrets: [GMAIL_USER, GMAIL_APP_PASSWORD],
    retryCount: 1,
  },
  async () => {
    const db = admin.firestore();
    const [cs, ps] = await Promise.all([db.collection("clientes").get(), db.collection("pedidos").get()]);
    const clientes = cs.docs.map((d) => ({ id: d.id, ...d.data() }));
    const pedidos = ps.docs.map((d) => ({ id: d.id, ...d.data() }));

    const resumen = armarResumen(clientes, pedidos, hoyBA());
    const { html, texto } = armarMail(resumen);

    const user = GMAIL_USER.value();
    const transporter = nodemailer.createTransport({
      service: "gmail",
      // La contraseña de aplicación se muestra con espacios ("abcd efgh ..."): se los sacamos
      auth: { user: user.trim(), pass: GMAIL_APP_PASSWORD.value().replace(/\s+/g, "") },
    });
    await transporter.sendMail({ from: `Modelar Moldes <${user}>`, to: user, subject: ASUNTO, text: texto, html });
    console.log(`Mail enviado: ${resumen.filas.length} clientes, ${money(resumen.total)}`);
  }
);

// Para probar las cuentas sin Firebase
exports._test = { armarResumen, armarMail };
