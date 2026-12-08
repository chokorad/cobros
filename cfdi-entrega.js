const DOCUMENT_LIMIT = 8 * 1024 * 1024;
const ZIP_LIMIT = 2 * DOCUMENT_LIMIT;
const UUID = /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i;
const CFDI_NS = 'http://www.sat.gob.mx/cfd/4';
const TIMBRE_NS = 'http://www.sat.gob.mx/TimbreFiscalDigital';
const decoder = new TextDecoder();

async function inflate(bytes, method, size) {
  if (method === 0 && bytes.length === size) return bytes;
  if (method !== 8) throw Error('El ZIP usa una compresión que Cobros no admite.');
  const output = new Uint8Array(size);
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > size) throw Error('El archivo extraído supera el tamaño indicado en el ZIP.');
      output.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
  if (offset !== size) throw Error('El ZIP está incompleto.');
  return output;
}

async function fromZip(file) {
  if (file.size < 22 || file.size > ZIP_LIMIT) throw Error('El tamaño del ZIP está fuera del límite de 16 MB.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const u16 = offset => view.getUint16(offset, true);
  const u32 = offset => view.getUint32(offset, true);
  let end = bytes.length - 22;
  const min = Math.max(0, end - 65535);
  while (end >= min && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length)) end--;
  if (end < min || u16(end + 4) || u16(end + 6) || u16(end + 8) !== 2 || u16(end + 10) !== 2) {
    throw Error('El ZIP debe contener únicamente un XML y un PDF.');
  }
  let offset = u32(end + 16);
  const centralStart = offset;
  if (offset + u32(end + 12) !== end) throw Error('El índice del ZIP no es válido.');
  const files = [];
  for (let i = 0; i < 2; i++) {
    if (offset + 46 > end || u32(offset) !== 0x02014b50 || u16(offset + 8) & 1) {
      throw Error('El ZIP está dañado o protegido con contraseña.');
    }
    const nameLength = u16(offset + 28);
    const next = offset + 46 + nameLength + u16(offset + 30) + u16(offset + 32);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    const compressedSize = u32(offset + 20);
    const size = u32(offset + 24);
    const local = u32(offset + 42);
    const method = u16(offset + 10);
    if (next > end || !/^[^/\\]+\.(xml|pdf)$/i.test(name) || size > DOCUMENT_LIMIT || !size
        || local + 30 > centralStart || u32(local) !== 0x04034b50 || u16(local + 8) !== method) {
      throw Error('El ZIP contiene un archivo no admitido o dañado.');
    }
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    if (start + compressedSize > centralStart) throw Error('El contenido del ZIP está incompleto.');
    files.push({ name, bytes: await inflate(bytes.subarray(start, start + compressedSize), method, size) });
    offset = next;
  }
  if (offset !== end) throw Error('El índice del ZIP contiene datos inesperados.');
  return files;
}

export function amountInCents(value) {
  const parts = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(String(value ?? ''));
  if (!parts || /[1-9]/.test((parts[2] || '').slice(2))) return null;
  return Number(parts[1]) * 100 + Number((parts[2] || '').padEnd(2, '0').slice(0, 2));
}

export async function readAttachments(selected) {
  const files = [...selected];
  let entries;
  if (files.length === 1 && /\.zip$/i.test(files[0].name)) {
    entries = await fromZip(files[0]);
  } else {
    if (files.length !== 2 || files.some(file => !file.size || file.size > DOCUMENT_LIMIT)) {
      throw Error('Selecciona un ZIP o un XML y un PDF de hasta 8 MB cada uno.');
    }
    entries = await Promise.all(files.map(async file => ({
      name: file.name, bytes: new Uint8Array(await file.arrayBuffer())
    })));
  }
  const xml = entries.find(file => /\.xml$/i.test(file.name));
  const pdf = entries.find(file => /\.pdf$/i.test(file.name));
  if (!xml || !pdf || decoder.decode(pdf.bytes.subarray(0, 5)) !== '%PDF-') {
    throw Error('Se requiere un XML y un PDF válido.');
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(xml.bytes);
  if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(text)) throw Error('El XML contiene una declaración no admitida.');
  const document = new DOMParser().parseFromString(text, 'application/xml');
  const root = document.documentElement;
  const receptors = root.getElementsByTagNameNS(CFDI_NS, 'Receptor');
  const stamps = root.getElementsByTagNameNS(TIMBRE_NS, 'TimbreFiscalDigital');
  const uuid = stamps[0]?.getAttribute('UUID')?.toUpperCase();
  const rfc = receptors[0]?.getAttribute('Rfc')?.toUpperCase();
  const total = amountInCents(root.getAttribute('Total'));
  if (root.namespaceURI !== CFDI_NS || root.localName !== 'Comprobante' || root.getAttribute('Version') !== '4.0'
      || root.getAttribute('TipoDeComprobante') !== 'I' || root.getAttribute('Moneda') !== 'MXN'
      || receptors.length !== 1 || stamps.length !== 1 || !UUID.test(uuid || '') || !rfc || !(total > 0)) {
    throw Error('El XML debe ser un CFDI 4.0 de ingreso en MXN con timbre fiscal.');
  }
  const pdfStem = pdf.name.replace(/\.pdf$/i, '');
  if (UUID.test(pdfStem) && pdfStem.toUpperCase() !== uuid) {
    throw Error('El folio en el nombre del PDF no coincide con el XML.');
  }
  const conceptos = [...root.getElementsByTagNameNS(CFDI_NS, 'Concepto')];
  const ultrasonido = conceptos.length > 0 && conceptos.every(concepto =>
    /\bultrasonidos?\b/i.test(concepto.getAttribute('Descripcion') || '')
  );
  const fechaEmision = (root.getAttribute('Fecha') || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaEmision)) throw Error('El XML no indica una fecha de emisión válida.');
  return { uuid, rfc, total, ultrasonido, fechaEmision, xml: xml.bytes, pdf: pdf.bytes };
}

function base64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

export function describesNamedStudies(invoice, files) {
  return invoice.tipo === 'hospital' && files.rfc === 'SSC780816HUA'
    && invoice.correoEntrega?.trim().toLowerCase() === 'fesantacatalina@gmail.com';
}

const dateFormat = new Intl.DateTimeFormat('es-MX', { dateStyle: 'long', timeZone: 'UTC' });
const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();

function studyLine(study, includeName, ultrasonido) {
  const rawType = clean(study.estudio);
  const typeWithName = rawType.replace(/^u\.?s\.?\s+(?=\S)/i, 'Ultrasonido ');
  const type = typeWithName || (ultrasonido ? 'Estudio de ultrasonido' : 'Estudio');
  const date = clean(study.fecha);
  let when = '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const instant = new Date(date + 'T00:00:00Z');
    if (!Number.isNaN(instant.getTime()) && instant.toISOString().slice(0, 10) === date) {
      when = ' realizado el ' + dateFormat.format(instant);
    }
  }
  const name = includeName ? clean(study.paciente) : '';
  return (name ? name + ' — ' : '') + type + when + '.';
}

export function invoiceEmailBody(invoice, files, linkedStudies) {
  const includeName = describesNamedStudies(invoice, files);
  const lines = linkedStudies.filter(study => clean(study.estudio) || (includeName && clean(study.paciente)))
    .map(study => studyLine(study, includeName, files.ultrasonido));
  const greeting = invoice.tipo === 'hospital' ? 'Les envío' : 'Le envío';
  const intro = greeting + ' adjuntos el XML y el PDF de la factura';
  let details;
  if (lines.length > 1) {
    details = [intro + ' de honorarios médicos correspondiente a los siguientes estudios:', '',
      ...lines.map(line => '- ' + line)];
  } else if (lines.length === 1) {
    details = [intro + ' correspondiente al siguiente estudio:', '', lines[0]];
  } else {
    details = [intro + (files.ultrasonido ? ' por los estudios de ultrasonido.' : ' por los servicios prestados.')];
  }
  return ['Buen día,', '', ...details, '', 'Quedo atento a cualquier aclaración.', '',
    'Atentamente,', 'Dr. Mario Quintero'].join('\r\n');
}

export function attachmentMessage(from, to, files, bcc, invoice, linkedStudies) {
  const email = /^[A-Z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i;
  if (!email.test(from) || !email.test(to) || (bcc && !email.test(bcc))) {
    throw Error('El correo de entrega guardado no es válido.');
  }
  const boundary = 'cobros-' + crypto.randomUUID();
  const mensaje = invoiceEmailBody(invoice, files, linkedStudies);
  const asunto = invoice.tipo === 'hospital' ? 'Factura de honorarios médicos' : 'Factura de servicios médicos';
  const asuntoMime = '=?UTF-8?B?' + base64(new TextEncoder().encode(asunto + ' ·')) + '?=';
  const parts = ['From: Dr. Mario Quintero <' + from + '>', 'To: ' + to, ...(bcc ? ['Bcc: ' + bcc] : []), 'Subject: ' + asuntoMime + '\r\n CFDI ' + files.uuid, 'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`, '',
    '--' + boundary, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
    base64(new TextEncoder().encode(mensaje)).match(/.{1,76}/g).join('\r\n')];
  for (const [extension, mime] of [['xml', 'application/xml'], ['pdf', 'application/pdf']]) {
    parts.push('--' + boundary, 'Content-Type: ' + mime,
      `Content-Disposition: attachment; filename="${files.uuid}.${extension}"`,
      'Content-Transfer-Encoding: base64', '', base64(files[extension]).match(/.{1,76}/g).join('\r\n'));
  }
  parts.push('--' + boundary + '--', '');
  return base64(new TextEncoder().encode(parts.join('\r\n'))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}


export async function archiveAttachments(token, folderId, files) {
  if (!/^[\w-]+$/.test(folderId) || !UUID.test(files.uuid)) throw Error('Carpeta o folio inválido.');
  const headers = { Authorization: 'Bearer ' + token };
  const endpoint = 'https://www.googleapis.com/drive/v3/files';
  const result = {};
  for (const [ext, mimeType] of [['xml', 'application/xml'], ['pdf', 'application/pdf']]) {
    const name = files.uuid + '.' + ext;
    const query = new URLSearchParams({
      q: "'" + folderId + "' in parents and trashed = false and name = '" + name + "'",
      fields: 'files(id,mimeType,sha256Checksum)', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true'
    });
    const lookup = await fetch(endpoint + '?' + query, { headers, signal: AbortSignal.timeout(20000) });
    if (!lookup.ok) throw Error('Drive no pudo abrir la carpeta configurada. Revisa el acceso en Ajustes.');
    const matches = (await lookup.json()).files;
    if (matches.length > 1) throw Error('Drive contiene archivos duplicados para este folio. Revisa la carpeta.');
    if (matches.length === 1) {
      if (matches[0].mimeType !== mimeType) throw Error('El archivo de Drive tiene un formato distinto al esperado.');
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', files[ext])),
        byte => byte.toString(16).padStart(2, '0')).join('');
      if (matches[0].sha256Checksum !== hash) throw Error('En Drive ya existe un archivo distinto con el mismo folio.');
      result[ext] = matches[0].id;
      continue;
    }
    const boundary = 'cobros-' + crypto.randomUUID();
    const metadata = JSON.stringify({ name, mimeType, parents: [folderId] });
    const body = new Blob([
      '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + metadata,
      '\r\n--' + boundary + '\r\nContent-Type: ' + mimeType + '\r\n\r\n', files[ext],
      '\r\n--' + boundary + '--\r\n'
    ]);
    const upload = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'multipart/related; boundary=' + boundary },
      body, signal: AbortSignal.timeout(45000)
    });
    if (!upload.ok) throw Error('Drive no pudo guardar el ' + ext.toUpperCase() + '.');
    result[ext] = (await upload.json()).id;
  }
  return { pdfId: result.pdf, xmlId: result.xml };
}

export async function pickArchiveFolder(token, apiKey, appId) {
  if (!globalThis.gapi) {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://apis.google.com/js/api.js';
      script.onload = resolve;
      script.onerror = () => reject(Error('No se pudo cargar el selector de Drive.'));
      document.head.append(script);
    });
  }
  await new Promise((resolve, reject) => gapi.load('picker', {
    callback: resolve, onerror: () => reject(Error('No se pudo iniciar el selector de Drive.')),
    timeout: 12000, ontimeout: () => reject(Error('El selector de Drive tardó demasiado.'))
  }));
  const p = google.picker;
  return new Promise(resolve => {
    const view = new p.DocsView(p.ViewId.FOLDERS).setIncludeFolders(true).setSelectFolderEnabled(true);
    new p.PickerBuilder().addView(view).setOAuthToken(token).setDeveloperKey(apiKey)
      .setAppId(appId).setOrigin(location.origin).setTitle('Selecciona la carpeta de facturas')
      .setCallback(data => {
        if (data.action === p.Action.PICKED) resolve(data.docs[0]);
        if (data.action === p.Action.CANCEL) resolve(null);
      }).build().setVisible(true);
  });
}
