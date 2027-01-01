'use strict';

function createPostgresCalendarDocuments(lib, doc, today) {
  const months = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli',
    'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const weekdays = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
  const weekdaysShort = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
  const esc = lib.esc;
  const dateParts = value => String(value || '').slice(0, 10).split('-').map(Number);
  const dayOf = value => {
    const [year, month, day] = dateParts(value);
    return year && month && day ? new Date(Date.UTC(year, month - 1, day)).getUTCDay() : -1;
  };
  const dateLong = value => {
    const [year, month, day] = dateParts(value);
    return year && month && day ? `${day} ${months[month - 1]} ${year}` : '-';
  };
  const dateShort = value => {
    const [year, month, day] = dateParts(value);
    return year && month && day ? `${day} ${shortMonths[month - 1]} ${year}` : '-';
  };
  const rangeLabel = (from, to) => {
    if (String(from) === String(to)) return dateLong(from);
    const [yearA, monthA, dayA] = dateParts(from);
    const [yearB, monthB, dayB] = dateParts(to);
    return yearA === yearB && monthA === monthB
      ? `${dayA} - ${dayB} ${months[monthA - 1]} ${yearA}`
      : `${dateShort(from)} - ${dateLong(to)}`;
  };
  const labelOf = (data, row) => data.kategoriLabel[row.kategori] || row.kategori || '';
  const groupRanges = rows => {
    const sorted = [...rows].sort((a, b) => String(a.tanggal).localeCompare(String(b.tanggal)));
    const out = [];
    const key = row => `${row.kategori}|${row.judul || ''}|${row.keterangan || ''}|${row.warna || ''}|${Number(row.nonaktif) === 1 ? 1 : 0}`;
    for (const row of sorted) {
      const last = out[out.length - 1];
      if (last && key(last.row) === key(row)) {
        const gap = (Date.parse(`${String(row.tanggal).slice(0, 10)}T00:00:00Z`)
          - Date.parse(`${last.sampai}T00:00:00Z`)) / 86400000;
        if (gap >= 1 && gap <= 3) { last.sampai = String(row.tanggal).slice(0, 10); continue; }
      }
      out.push({ row, dari: String(row.tanggal).slice(0, 10), sampai: String(row.tanggal).slice(0, 10) });
    }
    return out;
  };
  const calendarMap = data => new Map(data.rows.map(row => [String(row.tanggal).slice(0, 10), row]));
  const monthRows = (data, month) => data.rows.filter(row => String(row.tanggal).slice(0, 7) === month);
  const effectiveMonth = (data, month) => data.hariEfektif[month] || { hari: 0, libur: 0 };
  const contrastText = background => {
    const channels = String(background || '').slice(1).match(/.{2}/g);
    if (!channels || channels.length !== 3 || channels.some(value => !/^[0-9a-f]{2}$/i.test(value))) return '#111827';
    const luminance = hex => {
      const values = String(hex).slice(1).match(/.{2}/g);
      if (!values || values.length !== 3) return 0;
      const linear = values.map(value => {
        const channel = parseInt(value, 16) / 255;
        return channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    };
    const lightness = luminance(background);
    const ratio = color => {
      const target = luminance(color);
      return (Math.max(lightness, target) + 0.05) / (Math.min(lightness, target) + 0.05);
    };
    return ratio('#FFFFFF') >= ratio('#111827') ? '#FFFFFF' : '#111827';
  };
  const colorOf = (data, row) => {
    if (!row) return null;
    const custom = String(row.warna || '');
    if (/^#[0-9a-f]{6}$/i.test(custom)) return { bg: custom, text: contrastText(custom), border: custom };
    const color = data.warna[row.kategori] || data.warna.kegiatan;
    return { bg: color.bg, text: color.text, border: color.border || color.bg };
  };
  const activityLabel = row => Number(row.nonaktif) === 1
    ? row.kategori === 'ujian' ? 'Ujian' : row.kategori === 'libur' ? 'Libur' : 'Kegiatan'
    : 'KBM';

  function monthGrid(month, data, map) {
    const [year, monthNumber] = month.split('-').map(Number);
    const total = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
    const offset = (dayOf(`${month}-01`) + 6) % 7;
    const cells = Array(offset).fill(null);
    for (let day = 1; day <= total; day++) {
      const iso = `${month}-${String(day).padStart(2, '0')}`;
      cells.push({ day, iso, dow: dayOf(iso), row: map.get(iso) || null });
    }
    while (cells.length % 7) cells.push(null);
    const headers = weekdaysShort.map(label => `<div class="kdh">${label}</div>`).join('');
    const htmlCells = cells.map(cell => {
      if (!cell) return '<div class="kdd kosong"></div>';
      const schoolDay = data.cfg.hari.includes(cell.dow);
      const color = colorOf(data, cell.row);
      if (!color) return `<div class="kdd${schoolDay ? '' : ' minggu'}"><span class="kdnum">${cell.day}</span></div>`;
      return `<div class="kdd ada" style="background:${color.bg};color:${color.text};border-color:${color.border}">`
        + `<span class="kdnum">${cell.day}</span><span class="kdket">${activityLabel(cell.row)}</span></div>`;
    });
    const rows = [];
    for (let index = 0; index < htmlCells.length; index += 7) {
      rows.push(htmlCells.slice(index, index + 7).join(''));
    }
    const effective = effectiveMonth(data, month);
    const ranges = groupRanges(monthRows(data, month));
    const details = ranges.length
      ? `<ul class="kal-list">${ranges.map(range => {
        const color = colorOf(data, range.row);
        return `<li><span class="sw" style="background:${color.bg};border-color:${color.border}"></span>`
          + `<span class="ketx"><b>${esc(rangeLabel(range.dari, range.sampai))}</b> `
          + `${esc(range.row.judul || labelOf(data, range.row))}`
          + `${range.row.keterangan ? `<span class="ket2"> — ${esc(range.row.keterangan)}</span>` : ''}</span></li>`;
      }).join('')}</ul>` : '';
    return `<div class="kal-box">
      <div class="kal-head"><span class="mth">${months[monthNumber - 1]} ${year}</span>
        <span class="ef"><b class="ok">${effective.hari || 0}</b> hari efektif${effective.libur ? ` · <b class="lib">${effective.libur}</b> libur` : ''}</span></div>
      <div class="kal-days">${headers}${rows.join('')}</div>${details}
    </div>`;
  }

  function printHtml(data, query = {}) {
    const map = calendarMap(data);
    const landscape = String(query.orient || '').toLowerCase() === 'landscape';
    const paper = landscape ? { width: 297, height: 210, margin: 9 } : { width: 210, height: 297, margin: 9 };
    const widthPx = Math.round(((paper.width - paper.margin * 2) / 25.4) * 96);
    const coverage = String(query.cakupan || '').toLowerCase() === 'tahun' ? 'tahun' : 'semester';
    const requestedSemester = String(query.semester || 'all');
    const signature = () => {
      const signatureDate = `${data.tempat ? `${esc(data.tempat)}, ` : ''}${esc(data.tanggal || dateLong(today()))}`;
      return `<div class="ttd-grid"><div class="ttd-row">
        <div class="ttdc"><p>Kepala Sekolah,</p><p>&nbsp;</p><div class="sp"></div>
          <p class="nm">${esc(data.kepala.nama || '..............................')}</p>
          <p class="nip">NIP. ${esc(data.kepala.nip || '..............................')}</p></div>
        <div class="ttdc"><p>${signatureDate}</p><p>${esc(data.wakasek.jabatan)}</p><div class="sp"></div>
          <p class="nm">${esc(data.wakasek.nama || '..............................')}</p>
          <p class="nip">NIP. ${esc(data.wakasek.nip || '..............................')}</p></div>
      </div><div class="ttdp"><p>Pengawas Pembina,</p><div class="sp"></div>
        <p class="nm">${esc(data.pengawas.nama || '..............................')}</p>
        <p class="nip">NIP. ${esc(data.pengawas.nip || '..............................')}</p></div></div>`;
    };
    let content;
    if (coverage === 'tahun') {
      const yearMonths = data.bulanTahun.length ? data.bulanTahun : data.bagian.flatMap(part => part.bulan);
      content = `<div class="kal-sem"><section class="kal-page">
        ${doc.kop(data.settings, { simetris: true, balance: true, widthPx })}
        <h1 class="kal-judul">${esc(data.judul)}</h1>
        <p class="kal-sub">Tahun Pelajaran ${esc(data.ta.nama || '-')}</p>
        <div class="kal-wrap">${yearMonths.map(month => monthGrid(month, data, map)).join('')}</div>
        ${signature()}</section></div>`;
    } else {
      const selected = requestedSemester === '1' ? [data.bagian[0]]
        : requestedSemester === '2' ? [data.bagian[1]] : data.bagian;
      content = selected.map((part, index) => {
        const useLetterhead = index === 0;
        const title = useLetterhead ? esc(data.judul) : `${esc(data.judul)} - ${esc(part.label)}`;
        return `<div class="kal-sem${index ? ' pagebreak' : ''}"><section class="kal-page${useLetterhead ? '' : ' nokop'}">
          ${useLetterhead ? doc.kop(data.settings, { simetris: true, balance: true, widthPx }) : ''}
          <h1 class="kal-judul">${title}</h1>
          <p class="kal-sub">${useLetterhead ? `${esc(part.label)} · ` : ''}Tahun Pelajaran ${esc(data.ta.nama || '-')}</p>
          <div class="kal-wrap">${part.bulan.map(month => monthGrid(month, data, map)).join('')}</div>
          ${index === selected.length - 1 ? signature() : ''}
        </section></div>`;
      }).join('');
    }
    const qs = (override = {}) => {
      const params = new URLSearchParams();
      if (query.ta) params.set('ta', query.ta);
      const selectedCoverage = override.cakupan !== undefined ? override.cakupan : coverage;
      if (selectedCoverage === 'tahun') params.set('cakupan', 'tahun');
      const semester = override.semester !== undefined
        ? override.semester : selectedCoverage === 'semester' ? requestedSemester : 'all';
      if (selectedCoverage === 'semester' && semester && semester !== 'all') params.set('semester', semester);
      params.set('orient', override.orient || (landscape ? 'landscape' : 'portrait'));
      return `?${params.toString()}`;
    };
    const coverageLabel = coverage === 'tahun' ? 'Satu Tahun Pelajaran'
      : requestedSemester === '1' ? 'Semester 1' : requestedSemester === '2' ? 'Semester 2' : 'Per Semester';
    return `<!DOCTYPE html><html lang="id"><head><meta charset="utf-8">
<title>${esc(data.judul)} — ${esc(data.settings.sekolah_nama || '')}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
@page { size: A4 ${landscape ? 'landscape' : 'portrait'}; margin: 10mm ${paper.margin}mm 70mm; }
* { box-sizing: border-box; }
body { font-family: Inter; color: #0f172a; margin: 0; background: #eef2f7; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
${doc.kopCSS()}
.kop, .kop * { font-family: Inter; }
.kal-sem { background: #fff; max-width: ${paper.width}mm; margin: 12px auto 24px; padding: 10mm ${paper.margin}mm; box-shadow: 0 10px 30px rgba(15,23,42,.14); }
.pagebreak { page-break-before: always; }
h1.kal-judul { text-align: center; font-size: 15pt; font-weight: 800; letter-spacing: .3px; margin: 2px 0 1px; color: #0f172a; }
p.kal-sub { text-align: center; font-size: 9.5pt; color: #475569; margin: 0 0 9px; }
.kal-wrap { display: grid; grid-template-columns: repeat(${landscape ? 3 : 2}, minmax(0, 1fr)); gap: 10px; align-items: start; }
.kal-box { border: 1px solid #e2e8f0; border-radius: 16px; background: #fff; padding: 7px 8px 8px; page-break-inside: avoid; box-shadow: 0 1px 3px rgba(15,23,42,.08); }
.kal-head { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; margin-bottom: 5px; }
.kal-head .mth { font-size: 9.5pt; font-weight: 800; color: #1e293b; letter-spacing: .1px; }
.kal-head .ef { font-size: 6.4pt; font-weight: 600; color: #64748b; white-space: nowrap; }
.kal-head .ef .ok { color: #059669; }.kal-head .ef .lib { color: #e11d48; }
.kal-days { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 2px; text-align: center; }
.kdh { font-size: 5.8pt; font-weight: 700; letter-spacing: .3px; text-transform: uppercase; color: #94a3b8; padding-bottom: 1px; }
.kdd { border: 1px solid #e2e8f0; border-radius: 6px; background: #fff; color: #334155; padding: 1px 0; min-height: ${landscape ? 15 : 17}px; line-height: 1.05; }
.kdd.kosong { border: 0; background: transparent; }.kdd.minggu { border-color: #f1f5f9; background: #f8fafc; color: #94a3b8; }
.kdd .kdnum { display: block; font-weight: 700; font-size: 6.6pt; }.kdd .kdket { display: block; font-size: 4.8pt; font-weight: 700; letter-spacing: .2px; opacity: .95; }
ul.kal-list { list-style: none; margin: 5px 0 0; padding: 3px 0 0; border-top: 1px dashed #cbd5e1; }
ul.kal-list li { display: flex; align-items: flex-start; gap: 3px; font-size: 6.2pt; line-height: 1.3; color: #475569; padding: 1px 0; border-bottom: 1px dotted #e2e8f0; }
ul.kal-list li:last-child { border-bottom: 0; }ul.kal-list li .ketx { min-width: 0; }ul.kal-list li b { color: #334155; font-weight: 700; }.ket2 { color: #64748b; }
.sw { display: inline-block; flex: none; width: 6px; height: 6px; border: 1px solid #334155; margin-top: 1.5px; }
.ttd-grid { margin-top: 16px; page-break-inside: avoid; }.ttd-row { display: flex; justify-content: space-between; gap: 16px; }
.ttdc { flex: 1; text-align: center; font-size: 9pt; line-height: 1.3; }.ttdp { width: 42%; margin: 14px auto 0; text-align: center; font-size: 9pt; line-height: 1.3; }
.ttdc p, .ttdp p { margin: 0; }.ttdc .sp, .ttdp .sp { height: 44px; }.ttdc .nm, .ttdp .nm { font-weight: 700; text-decoration: underline; }.ttdc .nip, .ttdp .nip { font-size: 8.4pt; }
.bar { display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 6px; padding: 10px; max-width: ${paper.width}mm; margin: 0 auto; font-size: 12px; }
.bar .info { margin-right: auto; color: #475569; font-size: 11.5px; }.bar a, .bar button { font: inherit; font-size: 12.5px; font-weight: 700; border: 1px solid #0f766e; border-radius: 8px; background: #fff; color: #0f766e; padding: 7px 12px; cursor: pointer; text-decoration: none; display: inline-block; }
.bar .aktif { background: #0f766e; color: #fff; }.bar button.cetak { background: #ea580c; border-color: #ea580c; color: #fff; }
@media print { body { background: #fff; }.kal-sem { box-shadow: none; margin: 0; padding: 0; max-width: none; }.bar { display: none !important; }.kal-box { box-shadow: none; }.ttd-grid { position: fixed; left: 0; right: 0; bottom: -60mm; margin: 0; background: #fff; z-index: 20; } }
</style></head><body>
<div class="bar no-print"><span class="info">Cakupan: <b>${esc(coverageLabel)}</b> · Orientasi: <b>${landscape ? 'Landscape' : 'Portrait'}</b></span>
<a class="${coverage === 'tahun' ? 'aktif' : ''}" href="${esc(qs({ cakupan: 'tahun' }))}" data-kal-tahun>Satu Tahun</a>
<a class="${coverage === 'semester' ? 'aktif' : ''}" href="${esc(qs({ cakupan: 'semester' }))}" data-kal-semester>Per Semester</a>
<a class="${landscape ? '' : 'aktif'}" href="${esc(qs({ orient: 'portrait' }))}" data-kal-portrait>Portrait</a>
<a class="${landscape ? 'aktif' : ''}" href="${esc(qs({ orient: 'landscape' }))}" data-kal-landscape>Landscape</a>
<button class="cetak" onclick="window.print()">Cetak / Simpan PDF</button></div>${content}</body></html>`;
  }

  function excelRows(data) {
    const rows = [
      [{ v: String(data.settings.sekolah_nama || '').toUpperCase(), bold: true }],
      [{ v: data.judul, bold: true }],
      [`Tahun Pelajaran ${data.ta.nama || '-'}`],
      []
    ];
    for (const part of data.bagian) {
      rows.push([{ v: part.label.toUpperCase(), bold: true }]);
      rows.push([`Rentang tanggal efektif: ${dateLong(part.rentang.mulai)} s.d. ${dateLong(part.rentang.selesai)}`]);
      rows.push(['NO', 'TANGGAL', 'HARI', 'KATEGORI', 'JUDUL / KEGIATAN', 'KETERANGAN', 'KBM'].map(value => ({ v: value, bold: true })));
      if (!part.rows.length) rows.push(['—', 'Belum ada kegiatan pada semester ini', '', '', '', '', '']);
      part.rows.forEach((row, index) => rows.push([
        index + 1, lib.tglID(row.tanggal), weekdays[dayOf(row.tanggal)] || '',
        labelOf(data, row), row.judul || '', row.keterangan || '',
        Number(row.nonaktif) === 1 ? 'Tidak berlaku' : 'Tetap KBM'
      ]));
      rows.push([]);
      rows.push([{ v: 'REKAP RENTANG KEGIATAN', bold: true }]);
      rows.push(['RENTANG TANGGAL', 'KEGIATAN', 'KATEGORI'].map(value => ({ v: value, bold: true })));
      const ranges = groupRanges(part.rows);
      if (!ranges.length) rows.push(['—', 'Tidak ada kegiatan', '']);
      for (const range of ranges) rows.push([
        rangeLabel(range.dari, range.sampai), range.row.judul || '', labelOf(data, range.row)
      ]);
      rows.push([]);
    }
    rows.push([`Tanda tangan: Kepala Sekolah (${data.kepala.nama || '-'}) · ${data.wakasek.jabatan} (${data.wakasek.nama || '-'}) · Pembina/Pengawas (${data.pengawas.nama || '-'})`]);
    return rows;
  }

  function wordGrid(month, data, map) {
    const [year, monthNumber] = month.split('-').map(Number);
    const total = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
    const cells = Array(dayOf(`${month}-01`)).fill(null);
    for (let day = 1; day <= total; day++) {
      const iso = `${month}-${String(day).padStart(2, '0')}`;
      cells.push({ day, dow: dayOf(iso), row: map.get(iso) || null });
    }
    while (cells.length % 7) cells.push(null);
    const headers = weekdaysShort.map(label => `<th style="border:1px solid #94a3b8;background:#f1f5f9;font-size:7pt;padding:1px">${label}</th>`).join('');
    const output = cells.map(cell => {
      if (!cell) return '<td style="border:1px solid #e2e8f0"></td>';
      const schoolDay = data.cfg.hari.includes(cell.dow);
      if (!cell.row) return `<td style="border:1px solid #e2e8f0;background:${schoolDay ? '#FFFFFF' : '#F8FAFC'};font-size:7pt;text-align:center;vertical-align:middle;height:20px;padding:1px;color:${schoolDay ? '#111827' : '#94A3B8'}"><b>${cell.day}</b></td>`;
      const color = colorOf(data, cell.row);
      return `<td style="border:1px solid ${color.border};background:${color.bg};color:${color.text};font-size:7pt;text-align:center;vertical-align:middle;height:20px;padding:1px"><b>${cell.day}</b><br><span style="font-size:5pt">${activityLabel(cell.row)}</span></td>`;
    });
    const rows = [];
    for (let index = 0; index < output.length; index += 7) rows.push(`<tr>${output.slice(index, index + 7).join('')}</tr>`);
    const ranges = groupRanges(monthRows(data, month));
    return `<p style="margin:6px 0 2px;font-weight:bold;font-size:9pt;text-align:center;background:#f1f5f9;border:1px solid #94a3b8">${months[monthNumber - 1]} ${year}</p>
      <table style="border-collapse:collapse;width:100%"><thead><tr>${headers}</tr></thead><tbody>${rows.join('')}</tbody></table>
      ${ranges.length ? `<div style="font-size:7pt;border-top:1px dashed #94a3b8;margin-top:2px">${ranges.map(range => `<div style="border-bottom:1px dotted #e2e8f0"><b>${esc(rangeLabel(range.dari, range.sampai))}</b> ${esc(range.row.judul || labelOf(data, range.row))}</div>`).join('')}</div>` : ''}`;
  }

  function wordHtml(data, query = {}) {
    const map = calendarMap(data);
    const selectedSemester = String(query.semester || 'all');
    const parts = selectedSemester === '1' ? [data.bagian[0]]
      : selectedSemester === '2' ? [data.bagian[1]] : data.bagian;
    const signature = () => `<table style="width:100%;margin-top:18px;border:0"><tr>
      <td style="text-align:center;border:0;font-size:9pt">Kepala ${esc(data.settings.sekolah_nama || 'Sekolah')}<br><br><br><br>
        <b><u>${esc(data.kepala.nama || '..............................')}</u></b><br>NIP. ${esc(data.kepala.nip || '..............................')}</td>
      <td style="text-align:center;border:0;font-size:9pt">${data.tempat ? `${esc(data.tempat)}, ` : ''}${esc(dateLong(today()))}<br>${esc(data.wakasek.jabatan)}<br><br><br>
        <b><u>${esc(data.wakasek.nama || '..............................')}</u></b><br>NIP. ${esc(data.wakasek.nip || '..............................')}</td></tr></table>
      <table style="width:42%;margin:14px auto 0;border:0"><tr><td style="text-align:center;border:0;font-size:9pt">Pengawas Pembina<br><br><br><br>
        <b><u>${esc(data.pengawas.nama || '..............................')}</u></b><br>NIP. ${esc(data.pengawas.nip || '..............................')}</td></tr></table>`;
    const body = parts.map((part, index) => `${index ? '<p style="page-break-before:always"></p>' : ''}
      <h3 style="text-align:center;text-decoration:underline;margin:6px 0 2px">${esc(data.judul)}${index ? ` - ${esc(part.label)}` : ''}</h3>
      <p style="text-align:center;margin:0 0 8px">Tahun Pelajaran ${esc(data.ta.nama || '-')} · ${esc(part.label)}</p>
      <table style="width:100%;border:0"><tbody>${(() => {
        const output = [];
        for (let month = 0; month < part.bulan.length; month += 2) {
          output.push('<tr>');
          output.push(`<td style="width:50%;vertical-align:top;border:0;padding:3px">${wordGrid(part.bulan[month], data, map)}</td>`);
          output.push(part.bulan[month + 1]
            ? `<td style="width:50%;vertical-align:top;border:0;padding:3px">${wordGrid(part.bulan[month + 1], data, map)}</td>`
            : '<td style="width:50%;border:0"></td>');
          output.push('</tr>');
        }
        return output.join('');
      })()}</tbody></table>${signature()}`).join('');
    return doc.wordPage({
      settings: data.settings, title: data.judul,
      subtitle: `Tahun Pelajaran ${data.ta.nama || '-'}`,
      body
    });
  }

  return Object.freeze({
    printHtml,
    excelBuffer: data => lib.xlsxBuffer('Kalender Akademik', excelRows(data),
      [6, 16, 12, 30, 34, 34, 14, 30, 12, 12]),
    wordHtml
  });
}

module.exports = { createPostgresCalendarDocuments };
