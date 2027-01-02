import { useState, useEffect, useCallback, useRef } from "react";
import {
  BarChart, Bar, AreaChart, Area,
  XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, ReferenceLine
} from "recharts";
import { createPortal } from "react-dom";   // folha de ações por cima da tela inteira
import { supabase } from "./supabaseClient";

// ─── Constants ────────────────────────────────────────────────────────────────
const MONTHS      = ["Jan","Fev","Mar","Abr","Mai","Jun","Jul","Ago","Set","Out","Nov","Dez"];
const MONTHS_FULL = ["Janeiro","Fevereiro","Março","Abril","Maio","Junho","Julho","Agosto","Setembro","Outubro","Novembro","Dezembro"];

const CATS = {
  receita: ["Salário","13º Salário","PLR","Férias","Abono","Nilce","Cláudio","Outros"],
  despesa: ["Apartamento","Diarista","Celular","Amortização","Viagem","Outros"],
  reserva: ["Amortização","CDB"],   // tipos de reserva sugeridos (pode digitar outros)
};
// Tipo do lançamento → chave onde fica guardado no mês
const KEY = { receita:"receitas", despesa:"despesas", reserva:"reservas" };

// ─── Data helpers ─────────────────────────────────────────────────────────────
const emptyMonth = () => ({ receitas: [], despesas: [], reservas: [] });
const emptyYear  = () => { const m={}; for(let i=0;i<12;i++) m[i]=emptyMonth(); return { months:m }; };
const uid  = () => Math.random().toString(36).slice(2);
const fmt  = v => new Intl.NumberFormat("pt-BR",{style:"currency",currency:"BRL",minimumFractionDigits:0,maximumFractionDigits:0}).format(v||0);
const fmtK = v => { const a=Math.abs(v); return (v<0?"-":"")+(a>=1000?`${(a/1000).toFixed(1)}k`:a.toFixed(0)); };
// Emoji de cada lançamento (pelo nome). Os demais usam 📌.
const CAT_ICONS = {
  "Salário":"💼","Cartão de Crédito":"💳","13º Salário":"🎁","PLR":"🏆","Férias":"🌴","Abono":"📋",
  "Nilce":"👩‍🦰","Amortização Cláudio":"👤","Apartamento":"🏠","Diarista":"🧹","Celular":"📱",
  "Amortização":"🏠","Viagem":"✈️","Nubank":"🟪","CDB":"🏦",
};
// Busca ignorando espaços nas pontas e maiúsculas/minúsculas ("cdb " → 🏦)
const CAT_ICONS_NORM = Object.fromEntries(Object.entries(CAT_ICONS).map(([k,v])=>[k.trim().toLowerCase(),v]));
const catIcon = desc => CAT_ICONS_NORM[(desc||"").trim().toLowerCase()] || "📌";

// ─── Cartão: agrupamento por categoria ────────────────────────────────────────
// Normaliza o nome da categoria para comparação ("Amazon", " amazon " → "amazon")
const normCat = s => (s||"Sem categoria").trim().toLowerCase();

// Junta gastos do cartão com a mesma categoria numa linha só, somando os valores.
// Mantém o nome da 1ª ocorrência, guarda a data do último lançamento e conta
// quantos lançamentos foram somados (campo "count").
// Também serve para "limpar" duplicatas que já existiam antes desta versão.
function mergeCharges(list) {
  const map = new Map();
  (list||[]).forEach(c => {
    const k = normCat(c.category);
    if (map.has(k)) {
      const g = map.get(k);
      map.set(k, { ...g, value: g.value + c.value, count: (g.count||1) + (c.count||1), date: c.date });
    } else {
      map.set(k, { ...c, category: (c.category||"Sem categoria").trim(), count: c.count||1 });
    }
  });
  return [...map.values()];
}

// Converte "dd/mm/aaaa" (formato salvo nos gastos) em número para ordenar por data
const parseBR = s => { const [d,m,y]=(s||"").split("/").map(Number); return y ? new Date(y,m-1,d).getTime() : 0; };

// Lista das categorias do cartão usadas por último, em todos os meses e anos,
// sem repetir (mais recente primeiro). Alimenta a lista que abre no campo "Categoria".
function recentCategories(allData, limit=15) {
  const seen = new Map(); // nome normalizado → { nome, data mais recente }
  Object.values(allData||{}).forEach(yd => {
    Object.values(yd?.months||{}).forEach(md => {
      (md?.ccCharges||[]).forEach(c => {
        const k = normCat(c.category);
        const t = parseBR(c.date);
        if (!seen.has(k) || seen.get(k).t < t) seen.set(k, { name:(c.category||"Sem categoria").trim(), t });
      });
    });
  });
  return [...seen.values()].sort((a,b)=>b.t-a.t).slice(0,limit).map(x=>x.name);
}

// ─── Reservas: soma lançamentos do mesmo tipo ─────────────────────────────────
// Ao adicionar uma reserva de um tipo que já existe no mês (ex.: 2º aporte em CDB),
// soma no lançamento existente em vez de criar outra linha.
function pushReserva(list, entry) {
  const arr = [...(list||[])];
  const i = arr.findIndex(r => normCat(r.desc) === normCat(entry.desc));
  if (i < 0) return [...arr, entry];
  const r = arr[i];
  arr[i] = { ...r,
    planned: (r.planned||0) + (entry.planned||0),
    actual:  (r.actual==null && entry.actual==null) ? null : (r.actual||0) + (entry.actual||0) };
  return arr;
}

// Anos existentes nos dados, em ordem, até o ano informado
const yearsUpTo = (allData, year) =>
  Object.keys(allData||{}).map(Number).filter(y=>Number.isFinite(y) && y<=year).sort((a,b)=>a-b);

// Saldo acumulado de cada tipo de reserva desde o 1º mês com dados até (e incluindo)
// o mês informado, atravessando a virada do ano (dez → jan). Conta só o realizado.
// Retorna { "cdb": { name:"CDB", acum: 1234 }, ... }
function reserveBalances(allData, year, upToMonth) {
  const map = {};
  yearsUpTo(allData, year).forEach(y => {
    const last = y < year ? 11 : upToMonth;
    for (let i=0; i<=last; i++) {
      (allData[y]?.months?.[i]?.reservas||[]).forEach(r => {
        const k = normCat(r.desc);
        if (!map[k]) map[k] = { name:(r.desc||"").trim(), acum:0, plan:0 };
        map[k].acum += r.actual!=null ? r.actual : 0;   // acumulado realizado (confirmado)
        map[k].plan += r.planned||0;                    // acumulado planejado até o período
      });
    }
  });
  return map;
}

function calcMonth(month) {
  const rec = month.receitas||[], desp = month.despesas||[], res = month.reservas||[];
  const tPR = rec.reduce((s,r)=>s+(r.planned||0),0);
  const tPE = desp.reduce((s,r)=>s+(r.planned||0),0);
  const tPV = res.reduce((s,r)=>s+(r.planned||0),0);            // reservas planejadas
  // Apenas valores explicitamente realizados
  const tAR = rec.reduce((s,r)=>s+(r.actual!=null?r.actual:0),0);
  const tAE = desp.reduce((s,r)=>s+(r.actual!=null?r.actual:0),0);
  const tAV = res.reduce((s,r)=>s+(r.actual!=null?r.actual:0),0); // reservas realizadas
  const tAR_only = tAR;
  const tAE_only = tAE;
  // Saldo do mês = Receitas − Reservas − Despesas (o que sobra na conta corrente)
  return { tPR, tPE, tPV, tAR, tAE, tAV, tAR_only, tAE_only,
           planned:tPR-tPV-tPE, actual:tAR-tAV-tAE };
}

// Retorna true se o mês/ano é estritamente no futuro (após o mês atual)
const _today = new Date();
function isFutureMonth(year, monthIdx) {
  const curYear  = _today.getFullYear();
  const curMonth = _today.getMonth();
  return year > curYear || (year === curYear && monthIdx > curMonth);
}

// calcMonth com zeragem de meses futuros sem realizado
function calcMonthForDisplay(month, year, monthIdx) {
  const base = calcMonth(month);
  if (isFutureMonth(year, monthIdx)) {
    // Mês futuro sem nenhum realizado: zerar actual
    const hasAnyActual =
      (month.receitas||[]).some(r=>r.actual!=null) ||
      (month.despesas||[]).some(r=>r.actual!=null) ||
      (month.reservas||[]).some(r=>r.actual!=null);
    if (!hasAnyActual) {
      return { ...base, tAR:0, tAE:0, tAV:0, tAR_only:0, tAE_only:0, actual:0 };
    }
  }
  return base;
}

// Saldo em Conta: soma dos saldos mensais desde o 1º mês com dados até o mês
// informado, SEM zerar na virada do ano (o dinheiro em conta continua de dez para jan).
function calcCumulativeAll(allData, year, upToMonth) {
  let cumPlanned=0, cumActual=0;
  yearsUpTo(allData, year).forEach(y => {
    const last = y < year ? 11 : upToMonth;
    for (let i=0; i<=last; i++) {
      const s = calcMonthForDisplay(allData[y]?.months?.[i]||emptyMonth(), y, i);
      cumPlanned += s.planned; cumActual += s.actual;
    }
  });
  return { cumPlanned, cumActual };
}

// ─── Design tokens ────────────────────────────────────────────────────────────
const C = {
  // Fundos do iOS (modo escuro): preto, cartões agrupados e campos
  bg:"#000000", surface:"#2c2c2e", card:"#1c1c1e",
  border:"#38383a", borderHover:"#48484a",       // separadores
  // Cores do sistema iOS
  green:"#30d158", greenDim:"#30d15826", greenBorder:"#30d15840",
  purple:"#bf5af2", purpleDim:"#bf5af226",
  blue:"#0a84ff",  blueDim:"#0a84ff26",
  red:"#ff453a",   redDim:"#ff453a26",
  orange:"#ff9f0a",yellow:"#ffd60a",
  cyan:"#64d2ff",  cyanDim:"#64d2ff26",          // cor das reservas
  // Textos (rótulo primário, secundário, terciário)
  text:"#ffffff", textMid:"#ebebf5", textDim:"#8e8e93", textFaint:"#636366",
};
// ─── Regra de cores por % atingido (vale para o app inteiro) ─────────────────
// Usa o % arredondado (o mesmo número mostrado na tela).
// Despesas e cartão: abaixo de 100% verde (Ok) · 100% amarelo (Na meta) · acima de 100% vermelho (Excedido)
// Receitas, reservas e saldo do mês: sem regra de cor — valor realizado e % sempre brancos
function pctColor(pct, maisEhMelhor) {
  if (maisEhMelhor) return C.text;
  const p = Math.round(pct);
  return p<100 ? C.green : p===100 ? C.yellow : C.red;
}

// Fontes do sistema Apple (SF Pro) e números arredondados (SF Rounded), com fallback
const FONT     = `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", system-ui, sans-serif`;
const FONT_NUM = `ui-rounded, "SF Pro Rounded", -apple-system, BlinkMacSystemFont, system-ui, sans-serif`;

// Campo de texto estilo iOS: fundo cinza, sem borda, cantos arredondados
const inp = (extra={}) => ({
  background:C.surface, border:"1px solid transparent", borderRadius:10,
  color:C.text, padding:"11px 12px", fontSize:16, fontFamily:"inherit",
  outline:"none", transition:"border-color .2s", ...extra
});

// ─── Ícones (traço fino, no espírito dos SF Symbols) ──────────────────────────
const ICONS = {
  card:     ["M3 6.5h18a1 1 0 011 1v9a1 1 0 01-1 1H3a1 1 0 01-1-1v-9a1 1 0 011-1z","M2 10.5h20","M6 14.5h4"],
  bank:     ["M3 9.5L12 4l9 5.5","M5 10v7.5M9.7 10v7.5M14.3 10v7.5M19 10v7.5","M3 20h18"],
  calendar: ["M5 5h14a2 2 0 012 2v12a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2z","M3 10h18","M8 3v4M16 3v4"],
  chart:    ["M6 20v-8","M12 20V5","M18 20v-5"],
  list:     ["M9 6h12M9 12h12M9 18h12","M4 6h.01M4 12h.01M4 18h.01"],
  plus:     ["M12 5v14","M5 12h14"],
  check:    ["M5 12.5l4.5 4.5L19 7.5"],
  alert:    ["M12 8v5","M12 16.5h.01","M10.3 4.2L2.2 18a2 2 0 001.7 3h16.2a2 2 0 001.7-3L13.7 4.2a2 2 0 00-3.4 0z"],
  pencil:   ["M4 20h4L19 9a2.1 2.1 0 00-3-3L5 17v3z"],
  xmark:    ["M7 7l10 10","M17 7L7 17"],
  income:   ["M12 4v11","M7 10.5l5 5 5-5","M5 20h14"],
  expense:  ["M12 20V9","M7 13.5l5-5 5 5","M5 4h14"],
  repeat:   ["M17 3l3 3-3 3","M4 11V9.5A3.5 3.5 0 017.5 6H20","M7 21l-3-3 3-3","M20 13v1.5a3.5 3.5 0 01-3.5 3.5H4"],
  left:     ["M15 18l-6-6 6-6"],
  right:    ["M9 18l6-6-6-6"],
  down:     ["M6 9l6 6 6-6"],
  up:       ["M18 15l-6-6-6 6"],
  tray:     ["M3 13h5l1.5 2.5h5L16 13h5","M5.5 5h13L21 13v5a2 2 0 01-2 2H5a2 2 0 01-2-2v-5z"],
  clock:    ["M12 7.5V12l3 2","M12 3a9 9 0 110 18 9 9 0 010-18z"],
  trend:    ["M3 17l6-6 4 4 8-8","M15 7h6v6"],
  wallet:   ["M4 7h15a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V6a2 2 0 012-2h11","M16 13.5h2"],
};
// Ícone em SVG; size em px, color = cor do traço
function Ico({ name, size=18, color="currentColor", stroke=2 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color}
      strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round" style={{flexShrink:0,display:"block"}}>
      {(ICONS[name]||[]).map((d,i)=><path key={i} d={d}/>)}
    </svg>
  );
}
// Quadradinho colorido com ícone branco (como nos Ajustes do iOS)
function IconTile({ name, color, size=30 }) {
  return (
    <div style={{width:size,height:size,borderRadius:size*0.27,background:color,flexShrink:0,
      display:"flex",alignItems:"center",justifyContent:"center"}}>
      <Ico name={name} size={size*0.6} color="#fff" stroke={2.2}/>
    </div>
  );
}
// Ícone do lançamento: emoji num quadradinho com fundo na cor do tipo
function Mono({ name, color, size=32 }) {
  return (
    <div style={{width:size,height:size,borderRadius:size*0.3,background:`${color}26`,color,flexShrink:0,
      display:"flex",alignItems:"center",justifyContent:"center",fontSize:size*0.55,lineHeight:1}}>
      {catIcon(name)}
    </div>
  );
}
// Botão circular pequeno (editar, excluir, confirmar) estilo iOS
function RoundBtn({ icon, color, onClick, title }) {
  return (
    <button onClick={onClick} title={title} className="btn-hover"
      style={{width:30,height:30,borderRadius:15,border:"none",cursor:"pointer",padding:0,
        background:C.surface,display:"inline-flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
      <Ico name={icon} size={15} color={color} stroke={2.4}/>
    </button>
  );
}

// ─── Hook responsivo ──────────────────────────────────────────────────────────
function useIsMobile() {
  const [mobile, setMobile] = useState(() => window.innerWidth <= 640);
  useEffect(() => {
    const fn = () => setMobile(window.innerWidth <= 640);
    window.addEventListener("resize", fn);
    return () => window.removeEventListener("resize", fn);
  }, []);
  return mobile;
}

// Cartão estilo iOS: superfície lisa, cantos bem arredondados, sem borda nem brilho
// (o parâmetro accent ficou só por compatibilidade)
const glassCard = (accent, extra={}) => ({
  background:C.card, borderRadius:22,
  padding:"18px 18px", position:"relative", overflow:"hidden", ...extra
});

// ─── Global styles ────────────────────────────────────────────────────────────
const STYLES = `
  @keyframes fadeUp { from{opacity:0;transform:translateY(6px)} to{opacity:1;transform:translateY(0)} }
  @keyframes pulse  { 0%,100%{opacity:1} 50%{opacity:.4} }
  * { -webkit-tap-highlight-color: transparent; }
  body { background:#000; -webkit-font-smoothing:antialiased; }
  .fade-up  { animation: fadeUp .25s ease both; }
  .row-hover { transition: background .15s ease; }
  .row-hover:active { background:#2c2c2e !important; }
  .btn-hover { transition: opacity .15s, transform .15s; }
  .btn-hover:active { opacity:.6; transform:scale(.97); }
  input:focus, select:focus { border-color:#0a84ff !important; }
  input::placeholder { color:#636366; }
  ::-webkit-scrollbar { width:0; height:0; }
  .num { font-family:${FONT_NUM}; font-variant-numeric: tabular-nums; }

  /* ── Responsivo mobile ── */
  @media (max-width: 640px) {
    .mobile-year-row { display: flex !important; }
    .mobile-annual-year { display: flex !important; }
    .hero-grid   { flex-direction: column !important; }
    .tables-grid { grid-template-columns: 1fr !important; }
    .annual-charts-grid { grid-template-columns: 1fr !important; }
    .annual-hero-grid   { flex-direction: column !important; }
    .header-year { display: none !important; }
    .col-planejado { display: none !important; }
    .col-status    { display: none !important; }
    .entry-table   { table-layout: auto !important; }
    .entry-col-item    { width: 60% !important; }
    .entry-col-plan    { display: none !important; }
    .entry-col-real    { width: 40% !important; }
    .entry-col-status  { display: none !important; }
    .entry-editing-row { flex-direction: row !important; flex-wrap: wrap !important; align-items: center !important; gap: 6px !important; }
    .entry-editing-row > * { flex: 1 1 80px !important; min-width: 80px !important; max-width: 100% !important; }
    .entry-editing-row .edit-desc { flex: 1 1 100% !important; }
    .entry-editing-row .edit-btns { flex: 0 0 auto !important; width: auto !important; }
    .add-form-row  { flex-direction: column !important; }
    .cc-quick-add  { flex-direction: row !important; flex-wrap: wrap !important; gap: 6px !important; }
    .cc-field-val  { flex: 0 0 100px !important; min-width: 0 !important; }
    .cc-field-cat  { flex: 1 1 100px !important; min-width: 0 !important; }
    .cc-add-btn    { flex: 0 0 auto !important; }
    .repeat-radios { flex-direction: column !important; }
    .month-title-block h2 { font-size: 30px !important; }
    .content-pad   { padding: 16px 14px 40px !important; }
    .card-value    { font-size: 32px !important; }
    .balance-pill  { font-size: 12px !important; padding: 6px 12px !important; }
    .mobile-plan   { display: flex !important; }
    .mobile-btns   { display: flex !important; }
    .entry-val-col { padding-left: 18px !important; }
  }
  @media (min-width: 641px) {
    .mobile-plan { display: none !important; }
    .mobile-btns { display: none !important; }
    .mobile-annual-year { display: none !important; }
  }
`;

// ─── Status pill ──────────────────────────────────────────────────────────────
function StatusPill({ actual, planned, isReceita=false }) {
  if (!planned) return null;
  const v = (actual/planned)*100;
  let bg,tx,label;
  tx = pctColor(v, isReceita);          // cor pela regra única
  bg = `${tx}26`;
  const r = Math.round(v);
  if(isReceita){
    // receita/reserva: mais é melhor
    label = r>=100 ? "Ótimo" : "Baixo";
  } else {
    // despesa: abaixo de 100% = Ok · 100% = Na meta · acima = Excedido
    label = r<100 ? "Ok" : r===100 ? "Na meta" : "Excedido";
  }
  // Cápsula discreta: ponto colorido + texto
  return (
    <span style={{display:"inline-flex",alignItems:"center",gap:6,background:bg,color:tx,
      borderRadius:99,padding:"4px 10px",fontSize:13,fontWeight:600,whiteSpace:"nowrap"}}>
      <span style={{width:6,height:6,borderRadius:3,background:tx}}/>{label} · <span className="num">{v.toFixed(0)}%</span>
    </span>
  );
}

// ─── Progress bar ─────────────────────────────────────────────────────────────
// alwaysShow: mostra a barra mesmo com planejado zero (usado no Saldo do mês)
function ProgressBar({ actual, planned, label, ico, isReceita=false, alwaysShow=false }) {
  if (!planned && !alwaysShow) return null;
  // % só faz sentido com planejado positivo; com planejado ≤ 0 a barra fica vazia e o % vira "—"
  const valid  = planned>0;
  const rawPct = valid ? (actual/planned)*100 : 0;
  const pct    = Math.max(0, Math.min(rawPct,100));   // largura da barra entre 0% e 100%
  const color = pctColor(rawPct, isReceita);   // regra única de cores
  return (
    <div style={{marginBottom:18}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",marginBottom:8,gap:10}}>
        <span style={{color:C.text,fontSize:15,display:"flex",alignItems:"center",gap:8,fontWeight:500}}>
          {ico && <Ico name={ico} size={16} color={C.textDim}/>}{label}
        </span>
        <span className="num" style={{fontSize:15,fontWeight:600,color,whiteSpace:"nowrap"}}>
          {fmt(actual)}
          <span style={{color:C.textDim,fontWeight:400}}> / {fmt(planned)}</span>
        </span>
      </div>
      <div style={{background:C.surface,borderRadius:99,height:6,overflow:"hidden"}}>
        <div style={{width:`${pct}%`,background:color,height:"100%",borderRadius:99,
          transition:"width .65s cubic-bezier(.4,0,.2,1)"}}/>
      </div>
      <div style={{display:"flex",justifyContent:"space-between",marginTop:6}}>
        <span style={{fontSize:12,color:C.textDim}}>Realizado</span>
        <span className="num" style={{fontSize:12,color,fontWeight:600}}>{valid ? `${rawPct.toFixed(0)}%` : "—"}</span>
      </div>
    </div>
  );
}

// ─── Hero Cards ───────────────────────────────────────────────────────────────
// Card 1 · Saldo em Conta: saldo REALIZADO acumulado (Receitas − Despesas − Reservas,
//          cruzando anos) + planejado acumulado + botão "Ver reservas".
// Card 2 · Saldo do mês: saldo REALIZADO do mês em destaque e, menor, o planejado do mês.
// monthReservas: lançamentos de reserva do mês aberto (para mostrar o aporte no mês)
function BalanceHero({ planned, actual, cumPlanned, cumActual, monthLabel, reserveAcum, monthReservas=[] }) {
  const [showRes,setShowRes] = useState(false);   // lista de reservas aberta?

  // Reservas por tipo: acumulado realizado (só o confirmado) e acumulado planejado até o mês
  const reservas = Object.values(reserveAcum||{})
    .filter(r=>Math.round(r.acum)!==0 || Math.round(r.plan||0)!==0)
    .sort((a,b)=>(b.plan||0)-(a.plan||0));
  const totalRes  = reservas.reduce((s,r)=>s+r.acum,0);
  const totalPlan = reservas.reduce((s,r)=>s+(r.plan||0),0);

  return (
    <div className="fade-up hero-grid" style={{display:"flex",gap:16,marginBottom:20,flexWrap:"wrap"}}>
      {/* Saldo em Conta: título pequeno, valor grande em fonte arredondada (estilo app Saúde) */}
      <div style={glassCard(null,{flex:1,minWidth:0})}>
        <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:12}}>
          <IconTile name="bank" color={C.purple}/>
          <span style={{fontSize:15,color:C.text,fontWeight:600}}>Conta Corrente</span>
        </div>
        <div className="card-value num" style={{fontSize:38,fontWeight:700,lineHeight:1.05,letterSpacing:-0.5,
          color:cumActual>=0?C.text:C.red}}>
          {fmt(cumActual)}
        </div>
        <div style={{fontSize:15,color:C.textDim,marginTop:6,marginBottom:14}}>
          Planejado acum. <span className="num" style={{color:C.textMid,fontWeight:500}}>{fmt(cumPlanned)}</span>
        </div>

        {/* Botão "Ver reservas" (mesmo estilo do "Ver gastos" do cartão) */}
        <ToggleBtn open={showRes} onClick={()=>setShowRes(s=>!s)} label="Ver reservas"/>

        {/* Reservas realizadas no mês e acumuladas até o mês, por tipo */}
        {showRes && (
          <div style={{marginTop:14,borderTop:`1px solid ${C.border}`}}>
            {reservas.length===0 ? (
              <div style={{padding:"14px 0 2px",fontSize:15,color:C.textDim}}>Nenhuma reserva</div>
            ) : (<>
              <div style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) auto auto",gap:12,padding:"12px 0 6px",
                fontSize:13,color:C.textDim}}>
                <span>Tipo</span><span style={{textAlign:"right"}}>Acum. Real.</span><span style={{textAlign:"right"}}>Acum. Plan.</span>
              </div>
              {reservas.map(r=>(
                <div key={r.name} style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) auto auto",gap:12,
                  padding:"10px 0",borderTop:`1px solid ${C.border}`,fontSize:15,alignItems:"center"}}>
                  <span style={{color:C.text,display:"flex",alignItems:"center",gap:10,minWidth:0}}>
                    <Mono name={r.name} color={C.cyan} size={26}/>
                    <span style={{wordBreak:"break-word"}}>{r.name}</span>
                  </span>
                  {/* Realizado: só o que já foi confirmado na linha */}
                  <span className="num" style={{textAlign:"right",color:C.cyan,fontWeight:600,whiteSpace:"nowrap"}}>{fmt(r.acum)}</span>
                  {/* Planejado acumulado até o mês aberto */}
                  <span className="num" style={{textAlign:"right",color:C.textDim,whiteSpace:"nowrap"}}>{fmt(r.plan||0)}</span>
                </div>
              ))}
              <div style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) auto auto",gap:12,padding:"12px 0 0",
                borderTop:`1px solid ${C.border}`,alignItems:"center"}}>
                <span style={{fontSize:15,color:C.textDim}}>Total reservas</span>
                <span className="num" style={{fontSize:15,color:C.cyan,fontWeight:600,textAlign:"right"}}>{fmt(totalRes)}</span>
                <span className="num" style={{fontSize:15,color:C.textDim,textAlign:"right"}}>{fmt(totalPlan)}</span>
              </div>
            </>)}
          </div>
        )}
      </div>
    </div>
  );
}
// ─── Entry Row ────────────────────────────────────────────────────────────────
function EntryRow({ entry, type, onUpdate, onDelete }) {
  const [editing,setEditing] = useState(false);
  const [ld,setLd] = useState(entry.desc);
  const [lp,setLp] = useState(entry.planned||"");
  const [la,setLa] = useState(entry.actual!=null?entry.actual:"");

  // Editar permite mudar descrição, Planejado e Realizado.
  // Realizado em branco = lançamento fica PENDENTE (confirma depois no botão verde).
  const save = () => {
    const plannedVal = parseFloat(lp)||0;
    const actualVal  = la!=="" && !isNaN(parseFloat(la)) ? parseFloat(la) : null;
    onUpdate(entry.id,{desc:ld,planned:plannedVal,actual:actualVal});
    setEditing(false);
  };

  // Abre a edição com os valores atuais
  const openEdit = () => {
    setLd(entry.desc);
    setLp(entry.planned||"");
    setLa(entry.actual!=null ? entry.actual : "");
    setEditing(true);
  };
  // Total da fatura diferente do confirmado (ou ainda não confirmado) → mostra aviso
  const faturaPendente = entry.ccTotal!=null && entry.ccTotal!==entry.actual;
  // Botão confirmar aparece enquanto estiver pendente (ou se a fatura mudou)
  const pendente = entry.actual==null || faturaPendente;
  // Confirmar: dá como realizado. Na linha "Cartão de Crédito" usa o total da fatura;
  // nas demais, o valor planejado.
  const confirm = () => onUpdate(entry.id,{actual: entry.ccTotal!=null ? entry.ccTotal : (entry.planned||0)});

  const isRec  = type==="receita";
  const col    = isRec?C.green:C.red;
  const actVal = entry.actual!=null?entry.actual:entry.planned;
  const diff   = entry.actual!=null?entry.actual-entry.planned:0;

  if(editing) return (
    <tr style={{background:C.surface+"66",borderTop:`1px solid ${C.border}`}}>
      <td colSpan={4} style={{padding:"12px 16px"}}>
        <div className="entry-editing-row" style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"center"}}>
          {/* Descrição — linha inteira no mobile, flex normal no desktop */}
          <div className="edit-desc" style={{display:"flex",alignItems:"center",gap:10,flex:"1 1 160px",minWidth:120}}>
            <Mono name={ld} color={col} size={30}/>
            <input list={`ec-${type}-${entry.id}`} value={ld} onChange={e=>setLd(e.target.value)}
              style={inp({flex:1,minWidth:0})}/>
            <datalist id={`ec-${type}-${entry.id}`}>
              {CATS[isRec?"receita":"despesa"].map(c=><option key={c} value={c}/>)}
            </datalist>
          </div>
          {/* Planejado */}
          <input type="number" inputMode="decimal" value={lp} onChange={e=>setLp(e.target.value)}
            style={inp({flex:"1 1 90px",minWidth:80,maxWidth:150})} placeholder="Planejado"/>
          {/* Realizado (em branco = pendente) */}
          <input type="number" inputMode="decimal" value={la} onChange={e=>setLa(e.target.value)}
            style={inp({flex:"1 1 90px",minWidth:80,maxWidth:150})} placeholder="Realizado"/>
          {/* Botões: confirmar / cancelar */}
          <div className="edit-btns" style={{display:"flex",gap:8,flexShrink:0}}>
            <RoundBtn icon="check" color={C.green} onClick={save} title="Salvar"/>
            <RoundBtn icon="xmark" color={C.textDim} onClick={()=>setEditing(false)} title="Cancelar"/>
          </div>
        </div>
      </td>
    </tr>
  );

  return (
    <tr className="row-hover" style={{borderTop:`1px solid ${C.border}`}}>
      <td style={{padding:"12px 16px"}}>
        <div style={{display:"flex",alignItems:"center",gap:12}}>
          <Mono name={entry.desc} color={col}/>
          <div style={{minWidth:0}}>
            <div style={{color:C.text,fontSize:16,fontWeight:400,wordBreak:"break-word"}}>{entry.desc}</div>
            {/* Cartão: total da fatura aguardando confirmação no lápis */}
            {faturaPendente && (
              <div style={{fontSize:12,color:C.orange,marginTop:2}}>Fatura {fmt(entry.ccTotal)} · toque em confirmar</div>
            )}
            {entry.recurrent && (
              <div style={{fontSize:12,color:C.textDim,display:"flex",alignItems:"center",gap:4,marginTop:2}}>
                <Ico name="repeat" size={12} color={C.textDim}/> Recorrente
              </div>
            )}
          </div>
        </div>
      </td>
      <td className="col-planejado num" style={{padding:"12px 12px",color:C.textDim,fontSize:15}}>{fmt(entry.planned)}</td>
      <td className="entry-val-col" style={{padding:"12px 16px 12px 8px",fontSize:15}}>
        <div style={{display:"flex",flexDirection:"column",gap:3,alignItems:"flex-start"}}>
          {entry.actual!=null
            ? <div style={{display:"flex",flexDirection:"column",gap:1}}>
                <span className="num" style={{color:col,fontWeight:600,fontSize:16}}>{fmt(entry.actual)}</span>
                {diff!==0 && (
                  <span className="num" style={{fontSize:12,
                    color:isRec?(diff>0?C.green:C.red):(diff>0?C.red:C.green)}}>
                    {diff>0?"▲":"▼"} {fmt(Math.abs(diff))}
                  </span>
                )}
              </div>
            : <span style={{color:C.textDim,fontSize:13,display:"flex",alignItems:"center",gap:4}}>
                <Ico name="clock" size={14} color={C.textDim}/> Pendente
              </span>}
          {/* Planejado — só mobile */}
          {entry.planned>0 && (
            <span className="mobile-plan num" style={{display:"none",fontSize:12,color:C.textDim,gap:3,alignItems:"center"}}>
              plan. {fmt(entry.planned)}
            </span>
          )}
          {/* Botões — só mobile */}
          <div className="mobile-btns" style={{display:"none",gap:8,alignItems:"center",marginTop:4}}>
            {pendente && <RoundBtn icon="check" color={C.green} onClick={confirm} title="Confirmar"/>}
            <RoundBtn icon="pencil" color={C.blue} onClick={openEdit} title="Editar"/>
            <RoundBtn icon="xmark" color={C.red} onClick={()=>onDelete(entry.id)} title="Excluir"/>
          </div>
        </div>
      </td>
      <td className="col-status" style={{padding:"12px 16px 12px 8px"}}>
        <div style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap"}}>
          {!isRec && entry.planned>0 && <StatusPill actual={actVal} planned={entry.planned} isReceita={false}/>}
          {isRec  && entry.planned>0 && <StatusPill actual={actVal} planned={entry.planned} isReceita={true}/>}
          {pendente && <RoundBtn icon="check" color={C.green} onClick={confirm} title="Confirmar"/>}
          <RoundBtn icon="pencil" color={C.blue} onClick={openEdit} title="Editar"/>
          <RoundBtn icon="xmark" color={C.red} onClick={()=>onDelete(entry.id)} title="Excluir"/>
        </div>
      </td>
    </tr>
  );
}

// ─── Repetir lançamento (switch + modo + quantos meses) ───────────────────────
// Usado no formulário de novo lançamento e no Cartão de Crédito.
// Repete só dentro do ano aberto (até dezembro), como antes.
// includeCurrent: conta o mês atual como 1ª parcela (usado no cartão)
// amount: valor de cada parcela, para mostrar o total embaixo
function RepeatControl({ repeat, setRepeat, mode, setMode, count, setCount, monthIdx, bg=C.surface,
                         includeCurrent=false, amount=0 }) {
  const first = includeCurrent ? monthIdx : monthIdx+1;            // 1º mês que recebe o lançamento
  const remainingMonths = 12 - first;                               // quantos meses cabem até dezembro
  const nMeses = mode==="forever" ? remainingMonths : Math.min(count, remainingMonths);
  const total  = amount>0 ? amount*nMeses : 0;                      // valor total da repetição
  const segBg = bg===C.surface ? C.card : C.surface;   // fundo do segmentado contrasta com o da caixa
  return (
    <div style={{background:bg,borderRadius:12,padding:"12px 14px"}}>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:12,marginBottom:repeat?14:0}}>
        <div style={{fontSize:16,color:C.text,display:"flex",alignItems:"center",gap:8}}>
          <Ico name="repeat" size={16} color={C.purple}/> Repetir lançamento
        </div>
        {/* Switch verde no padrão do iOS */}
        <div onClick={()=>setRepeat(r=>!r)}
          style={{width:51,height:31,borderRadius:99,cursor:"pointer",
            background:repeat?C.green:"#39393d",transition:"background .2s",position:"relative",flexShrink:0}}>
          <div style={{position:"absolute",top:2,left:repeat?22:2,width:27,height:27,
            borderRadius:99,background:"white",transition:"left .2s",boxShadow:"0 2px 4px #0006"}}/>
        </div>
      </div>

      {repeat && (
        <div style={{display:"flex",gap:12,flexDirection:"column"}} className="fade-up">
          {/* Modo: N meses ou todos (controle segmentado) */}
          <div style={{display:"flex",background:segBg,borderRadius:9,padding:2}}>
            {[{val:"months",label:"Próximos meses"},{val:"forever",label:"Todos os meses restantes"}].map(opt=>(
              <button key={opt.val} onClick={()=>setMode(opt.val)}
                style={{flex:1,border:"none",cursor:"pointer",borderRadius:7,padding:"7px 8px",fontFamily:"inherit",
                  fontSize:13,fontWeight:mode===opt.val?600:400,
                  background:mode===opt.val?"#636366":"transparent",color:C.text}}>
                {opt.label}
              </button>
            ))}
          </div>

          {mode==="months" && remainingMonths>0 && (
            <div style={{display:"flex",flexDirection:"column",gap:8}}>
              <label style={{fontSize:13,color:C.textDim}}>
                {includeCurrent ? "Quantas parcelas (contando este mês)" : "Quantos meses"}
              </label>
              {/* Campo para digitar a quantidade (1 até os meses restantes do ano) */}
              <MonthsInput count={count} setCount={setCount} max={remainingMonths} bg={segBg}/>
              <div style={{fontSize:13,color:C.textDim}}>
                Será adicionado em: {MONTHS.slice(first,first+count).join(", ")||"—"}
              </div>
            </div>
          )}

          {mode==="forever" && remainingMonths>0 && (
            <div style={{fontSize:13,color:C.textDim}}>
              Será adicionado em todos os meses: {MONTHS.slice(first).join(", ")}
            </div>
          )}

          {/* Valor total da repetição (ex.: 5 × R$ 100 = R$ 500) */}
          {total>0 && remainingMonths>0 && (
            <div className="num" style={{fontSize:12,color:C.textDim}}>
              Total: <span style={{color:C.text,fontWeight:600}}>{fmt(total)}</span> ({nMeses} × {fmt(amount)})
            </div>
          )}

          {remainingMonths===0 && (
            <div style={{fontSize:13,color:C.textDim}}>Dezembro é o último mês — sem meses seguintes para repetir.</div>
          )}
        </div>
      )}
    </div>
  );
}

// Campo "Quantos meses": guarda o texto digitado e só atualiza a quantidade quando
// for um número válido (1 até o máximo). Ao sair do campo, volta para o valor válido.
function MonthsInput({ count, setCount, max, bg }) {
  const [txt,setTxt] = useState(String(count));
  return (
    <div style={{display:"flex",alignItems:"center",gap:8}}>
      <input type="number" inputMode="numeric" min={1} max={max} value={txt}
        onChange={e=>{
          setTxt(e.target.value);
          const n=parseInt(e.target.value);
          if(n>0) setCount(Math.min(n,max));
        }}
        onBlur={()=>setTxt(String(count))}
        style={inp({width:80,padding:"8px 10px",fontSize:16,background:bg,textAlign:"center"})}/>
      <span style={{fontSize:14,color:C.textDim}}>de {max} restante{max!==1?"s":""}</span>
    </div>
  );
}

// ─── Folha de ações (estilo "action sheet" do iOS) ────────────────────────────
// Pergunta se apaga só este lançamento recorrente ou também os dos meses futuros.
function DeleteSheet({ name, onOne, onSeries, onCancel,
                       title, oneLabel="Apagar só este lançamento",
                       seriesLabel="Apagar este e os dos próximos meses", color=C.red }) {
  const btn = {width:"100%",background:"none",border:"none",padding:"16px",fontSize:18,fontFamily:"inherit",cursor:"pointer"};
  // Renderiza no <body> para ficar fixa na tela (fora dos blocos com animação)
  return createPortal(
    <div onClick={onCancel} style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.45)",zIndex:500,fontFamily:FONT,
      display:"flex",alignItems:"flex-end",justifyContent:"center",padding:"0 8px 10px"}}>
      <div onClick={e=>e.stopPropagation()} className="fade-up" style={{width:"100%",maxWidth:480}}>
        <div style={{background:"#2c2c2eF5",backdropFilter:"blur(20px)",WebkitBackdropFilter:"blur(20px)",borderRadius:14,overflow:"hidden",marginBottom:8}}>
          <div style={{padding:"14px 16px",textAlign:"center",fontSize:13,color:C.textDim,borderBottom:`0.5px solid ${C.border}`}}>
            {title || `“${name}” é um lançamento recorrente.`}
          </div>
          <button className="btn-hover" onClick={onOne} style={{...btn,color,borderBottom:`0.5px solid ${C.border}`}}>
            {oneLabel}
          </button>
          <button className="btn-hover" onClick={onSeries} style={{...btn,color}}>
            {seriesLabel}
          </button>
        </div>
        <div style={{background:"#2c2c2e",borderRadius:14,overflow:"hidden"}}>
          <button className="btn-hover" onClick={onCancel} style={{...btn,color:C.blue,fontWeight:600}}>Cancelar</button>
        </div>
      </div>
    </div>,
    document.body
  );
}

// ─── Credit Card Widget ───────────────────────────────────────────────────────
// nextMonthData: dados do mês em que a fatura cai (em dezembro, é janeiro do ano seguinte)
// nextLabel:     rótulo desse mês, ex. "Jan/27"
// onSyncCC:      grava o mês atual e o mês da fatura de uma vez (mesmo se forem anos diferentes)
// recentCats:    categorias usadas recentemente (todos os meses), para a lista de sugestões
// year/monthIdx: mês aberto · onAddCharge(targets, gasto): grava o gasto nos meses indicados
// yearMonths: meses do ano (para achar as outras parcelas) · onCCSeries: altera/apaga a série inteira
function CreditCardWidget({ monthData, nextMonthData, nextLabel, onSyncCC, recentCats=[], year, monthIdx, onAddCharge,
                            yearMonths={}, onCCSeries }) {
  // Repetir o gasto nos próximos meses (mesma lógica do formulário de lançamentos)
  const [repeat,setRepeat]           = useState(false);
  const [repeatMode,setRepeatMode]   = useState("months");
  const [repeatCount,setRepeatCount] = useState(3);
  const [newCharge,setNewCharge] = useState("");
  const [newCat,setNewCat]       = useState("");
  const [showSug,setShowSug]     = useState(false); // lista de categorias aberta?
  const [editPlan,setEditPlan]   = useState(false);
  const [planInput,setPlanInput] = useState("");
  const [collapsed,setCollapsed] = useState(true);

  // Gastos individuais do mês (cada lançamento é guardado separado).
  // Lançamentos antigos já somados por categoria aparecem como um item com "count".
  const charges    = monthData.ccCharges||[];
  const totalCharges = charges.reduce((s,c)=>s+c.value,0);
  const nGastos    = charges.reduce((s,c)=>s+(c.count||1),0);       // quantidade de lançamentos

  // Lista: categoria aberta e gasto em edição
  const [openCat,setOpenCat]   = useState(null);                    // categoria expandida (pontuais)
  const [editId,setEditId]     = useState(null);                    // gasto sendo editado
  const [editCat,setEditCat]   = useState("");
  const [editVal,setEditVal]   = useState("");
  const [seriesAsk,setSeriesAsk] = useState(null);                  // {tipo:"del"|"edit", c, patch}

  // ── Agendados: identifica a série de cada gasto recorrente ──
  // Novos: têm c.series (id, n, of). Antigos (antes desta versão): não têm marcação,
  // então são reconhecidos por mesma categoria + mesmo valor em meses seguidos do ano.
  const chargesOf = (m) => m===monthIdx ? charges : (yearMonths[m]?.ccCharges||[]);
  const mesmoGasto = (a,b) => !a.series && !b.series && !(a.count>1) && !(b.count>1)
                              && normCat(a.category)===normCat(b.category) && Math.abs(a.value-b.value)<0.005;
  const seriesInfo = (c) => {
    if(c.series){
      // Procura a mesma série nos outros meses do ano: {m, id} de cada parcela
      const itens=[];
      for(let m=0;m<12;m++){ const x=chargesOf(m).find(k=>k.series?.id===c.series.id); if(x) itens.push({m,id:x.id}); }
      return { n:c.series.n, of:c.series.of, itens };
    }
    if(c.count>1) return null;
    // Antigo: sequência de meses consecutivos com o mesmo gasto
    let ini=monthIdx, fim=monthIdx;
    while(ini>0  && chargesOf(ini-1).some(k=>mesmoGasto(k,c))) ini--;
    while(fim<11 && chargesOf(fim+1).some(k=>mesmoGasto(k,c))) fim++;
    if(fim===ini) return null;                                      // só neste mês = pontual
    const itens=[];
    for(let m=ini;m<=fim;m++){ const x=m===monthIdx?c:chargesOf(m).find(k=>mesmoGasto(k,c)); itens.push({m,id:x.id}); }
    return { n:monthIdx-ini+1, of:fim-ini+1, itens };
  };

  // planned do mês SEGUINTE (onde a fatura vai cair) — pode ser jan do ano seguinte
  const nextCCEntry    = nextMonthData?.despesas?.find(e=>e.desc==="Cartão de Crédito");
  const plannedNext    = nextCCEntry?.planned||0;

  // Para barra de progresso e "RESTA", usa o planejado do mês seguinte
  const planned    = plannedNext;
  const pctRaw     = planned>0?(totalCharges/planned)*100:0;
  const pct        = Math.min(pctRaw,100);
  const barColor   = pctColor(pctRaw, false);   // cartão: quanto menos, melhor

  // Sincroniza ccCharges no mês atual E lança o actual (e o planned, se alterado) no mês SEGUINTE
  const syncDespesas = (newCharges, newPlannedNext) => {
    const total = newCharges.reduce((s,c)=>s+c.value,0);

    // 1. Atualiza ccCharges no mês atual, preservando planned e actual da entrada CC atual
    let newDesp = [...monthData.despesas];
    const idx   = newDesp.findIndex(e=>e.desc==="Cartão de Crédito");
    const curEntry = {
      id: idx>=0?newDesp[idx].id:uid(),
      desc:"Cartão de Crédito",
      planned: idx>=0?newDesp[idx].planned:0,  // mantém planned do mês atual inalterado
      actual:  idx>=0?newDesp[idx].actual:null,
      recurrent:false,
    };
    if(idx>=0) newDesp[idx]=curEntry; else newDesp.push(curEntry);
    const updatedCurrentMonth = {...monthData, ccCharges:newCharges, despesas:newDesp};

    // 2. Lança o total como actual E (se fornecido) o newPlannedNext como planned no mês SEGUINTE.
    //    Em dezembro, o "mês seguinte" é janeiro do ano seguinte (resolvido no App).
    const nextMonth = {...emptyMonth(), ...(nextMonthData||{})};
    let nextDesp = [...nextMonth.despesas];
    const nextIdx = nextDesp.findIndex(e=>e.desc==="Cartão de Crédito");
    // O realizado do mês seguinte NÃO é mais alterado aqui: só muda quando você
    // confirma no ✎ da linha "Cartão de Crédito" daquele mês. Aqui só guardamos
    // o total da fatura (ccTotal), usado como sugestão na hora de confirmar.
    const prevNext = nextIdx>=0 ? nextDesp[nextIdx] : null;
    const nextEntry = {
      ...(prevNext||{}),
      id: prevNext?prevNext.id:uid(),
      desc:"Cartão de Crédito",
      planned: newPlannedNext!=null ? newPlannedNext : (prevNext?prevNext.planned:0),
      actual: prevNext ? (prevNext.actual ?? null) : null,   // mantém o que já foi confirmado
      ccTotal: total,                                         // total atual da fatura
      recurrent:false,
    };
    if(nextIdx>=0) nextDesp[nextIdx]=nextEntry; else nextDesp.push(nextEntry);

    // Grava os dois meses numa única atualização
    onSyncCC(updatedCurrentMonth, {...nextMonth, despesas:nextDesp});
  };

  const addCharge = () => {
    const v=parseFloat(newCharge);
    if(!v||v<=0) return;
    const cat = newCat.trim()||"Sem categoria";
    const base = {value:v,date:new Date().toLocaleDateString("pt-BR"),category:cat};
    // Meses que recebem o gasto. Com "Repetir", o mês atual conta como 1ª parcela
    // (ex.: 5 parcelas em Jan = Jan, Fev, Mar, Abr, Mai), até dezembro.
    let meses=[monthIdx];
    if(repeat){
      const n = repeatMode==="forever" ? 12-monthIdx : Math.max(1,Math.min(repeatCount, 12-monthIdx));
      meses = Array.from({length:n},(_,i)=>monthIdx+i);
    }
    // Parcelado: cada mês recebe o gasto com o número da parcela (ex.: 2/5)
    const sid = meses.length>1 ? uid() : null;
    const targets = meses.map((m,i)=>({ y:year, m,
      charge: sid ? {...base, series:{id:sid, n:i+1, of:meses.length}} : base }));
    onAddCharge(targets);
    setNewCharge(""); setNewCat(""); setRepeat(false); setRepeatCount(3);
  };

  // Excluir UM lançamento específico (só neste mês)
  const removeOne = (cid) => syncDespesas(charges.filter(c=>c.id!==cid),null);
  // Excluir: se for agendado (série), pergunta se é só este ou a série inteira
  const removeCharge = (cid) => {
    const c=charges.find(k=>k.id===cid);
    if(c && seriesInfo(c)) setSeriesAsk({tipo:"del", c});
    else removeOne(cid);
  };
  // Editar UM lançamento específico (categoria e valor)
  const startEdit = (c) => { setEditId(c.id); setEditCat(c.category||""); setEditVal(String(c.value)); };
  const saveEdit  = () => {
    const v=parseFloat(editVal);
    if(!v||v<=0) return;
    const patch={value:v, category:editCat.trim()||"Sem categoria"};
    const c=charges.find(k=>k.id===editId);
    setEditId(null);
    // Agendado: pergunta se a alteração vale só para este mês ou para a série inteira
    if(c && seriesInfo(c)) { setSeriesAsk({tipo:"edit", c, patch}); return; }
    syncDespesas(charges.map(k=>k.id===c.id ? {...k,...patch} : k), null);
  };
  // Resposta da pergunta (só este / série inteira)
  const answerSeries = (todos) => {
    const {tipo,c,patch}=seriesAsk; setSeriesAsk(null);
    if(!todos){
      if(tipo==="del") removeOne(c.id);
      else syncDespesas(charges.map(k=>k.id===c.id ? {...k,...patch} : k), null);
      return;
    }
    // Série inteira: todas as parcelas do ano (meses anteriores e futuros)
    onCCSeries(year, seriesInfo(c).itens, tipo==="del" ? null : patch);
  };

  const savePlan = () => {
    const v=parseFloat(planInput)||0;
    syncDespesas(charges, v); // v vai para o planned do mês seguinte
    setEditPlan(false);
  };

  // Sugestões: categorias recentes, filtradas pelo que já foi digitado
  const typed    = normCat(newCat||"");
  const sugCats  = recentCats.filter(c => !newCat.trim() || (normCat(c).includes(typed) && normCat(c)!==typed));

  const resta = planned - totalCharges;   // quanto ainda cabe no previsto da fatura

  return (
    <div style={glassCard(null,{marginBottom:16,overflow:"visible"})}>

      {/* Cabeçalho: ícone + título + quantidade de gastos */}
      <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:14}}>
        <IconTile name="card" color={C.blue}/>
        <div style={{minWidth:0}}>
          <div style={{fontSize:17,color:C.text,fontWeight:600}}>Cartão de Crédito</div>
          <div style={{fontSize:13,color:C.textDim}}>{nGastos} gasto{nGastos!==1?"s":""} no mês</div>
        </div>
      </div>

      {/* Destaque principal: quanto ainda resta do previsto da fatura */}
      <div style={{marginBottom:16}}>
        <div style={{fontSize:13,color:C.textDim,marginBottom:2}}>Resta</div>
        <div className="card-value num" style={{fontSize:36,fontWeight:700,lineHeight:1.05,letterSpacing:-0.5,
          color:C.text}}>
          {resta>=0?"":"-"}{fmt(Math.abs(resta))}
        </div>
      </div>

      {/* Barra de atingimento (mesmo visual/lógica das barras do Painel de Controle):
          gasto até agora / previsto da fatura do mês seguinte (lápis edita o previsto) */}
      <div style={{marginBottom:16}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",marginBottom:8,gap:10}}>
          <span style={{color:C.text,fontSize:15,display:"flex",alignItems:"center",gap:8,fontWeight:500,minWidth:0}}>
            <Ico name="card" size={16} color={C.textDim}/>Fatura{nextLabel && <span style={{color:C.textDim}}> · {nextLabel}</span>}
          </span>
          {editPlan ? (
            <div style={{display:"flex",gap:8,alignItems:"center"}}>
              <input type="number" inputMode="decimal" value={planInput} onChange={e=>setPlanInput(e.target.value)}
                autoFocus onKeyDown={e=>{if(e.key==="Enter")savePlan();if(e.key==="Escape")setEditPlan(false);}}
                style={inp({width:110,padding:"6px 10px",fontSize:16})} placeholder="Previsto"/>
              <RoundBtn icon="check" color={C.green} onClick={savePlan} title="Salvar previsto"/>
            </div>
          ) : (
            <span className="num" onClick={()=>{setPlanInput(plannedNext||"");setEditPlan(true);}}
              style={{fontSize:15,fontWeight:600,color:barColor,whiteSpace:"nowrap",cursor:"pointer",
                display:"inline-flex",alignItems:"center",gap:6}}>
              {fmt(totalCharges)}
              <span style={{color:C.textDim,fontWeight:400}}> / {plannedNext?fmt(plannedNext):"definir"}</span>
              <Ico name="pencil" size={13} color={C.blue}/>
            </span>
          )}
        </div>
        <div style={{background:C.surface,borderRadius:99,height:6,overflow:"hidden"}}>
          <div style={{width:`${pct}%`,background:barColor,height:"100%",borderRadius:99,
            transition:"width .65s cubic-bezier(.4,0,.2,1)"}}/>
        </div>
        <div style={{display:"flex",justifyContent:"space-between",marginTop:6}}>
          <span style={{fontSize:12,color:C.textDim}}>Realizado</span>
          <span className="num" style={{fontSize:12,color:barColor,fontWeight:600}}>{planned>0?`${pctRaw.toFixed(0)}%`:"—"}</span>
        </div>
      </div>

      {/* Novo gasto: sempre visível, acima do "Ver gastos" */}
      <div style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) 104px auto",gap:8,alignItems:"stretch",marginBottom:14}}>
        {/* 1º campo (esquerda): Categoria, com lista de recentes ao tocar */}
        <div style={{position:"relative",display:"flex",alignItems:"center",minWidth:0,
          background:C.surface,borderRadius:10,padding:"0 12px"}}>
          <input value={newCat} onChange={e=>{setNewCat(e.target.value);setShowSug(true);}}
            placeholder="Categoria" autoComplete="off"
            onFocus={()=>setShowSug(true)}
            // Fecha com pequeno atraso para o toque na sugestão ser registrado antes
            onBlur={()=>setTimeout(()=>setShowSug(false),200)}
            style={{background:"transparent",border:"none",outline:"none",color:C.text,
              fontSize:16,fontFamily:"inherit",padding:"10px 0",flex:1,minWidth:0}}
            onKeyDown={e=>{if(e.key==="Enter"){setShowSug(false);addCharge();} if(e.key==="Escape")setShowSug(false);}}/>

          {/* Lista suspensa com as últimas categorias usadas (estilo menu do iOS) */}
          {showSug && sugCats.length>0 && (
            <div style={{position:"absolute",top:"calc(100% + 6px)",left:0,right:0,zIndex:50,
              background:"#2c2c2eF2",backdropFilter:"blur(20px)",WebkitBackdropFilter:"blur(20px)",borderRadius:14,
              boxShadow:"0 10px 30px #0009",maxHeight:260,overflowY:"auto"}}>
              <div style={{padding:"9px 14px 6px",fontSize:12,color:C.textDim}}>Recentes</div>
              {sugCats.map(c=>(
                <div key={c}
                  onClick={()=>{setNewCat(c);setShowSug(false);}} // preenche o campo com a categoria
                  className="row-hover"
                  style={{padding:"11px 14px",fontSize:16,color:C.text,cursor:"pointer",
                    borderTop:`1px solid ${C.border}`}}>
                  {c}
                </div>
              ))}
            </div>
          )}
        </div>
        {/* 2º campo (direita): Valor */}
        <div style={{display:"flex",alignItems:"center",gap:4,minWidth:0,
          background:C.surface,borderRadius:10,padding:"0 12px"}}>
          <span style={{fontSize:15,color:C.textDim,flexShrink:0}}>R$</span>
          <input type="number" inputMode="decimal" value={newCharge} onChange={e=>setNewCharge(e.target.value)}
            placeholder="Valor"
            style={{background:"transparent",border:"none",outline:"none",color:C.text,
              fontSize:16,fontFamily:"inherit",padding:"10px 0",flex:1,minWidth:0}}
            onKeyDown={e=>e.key==="Enter"&&addCharge()}/>
        </div>
        {/* Botão preenchido azul, padrão de ação principal do iOS */}
        <button onClick={addCharge} className="btn-hover"
          style={{background:C.blue,border:"none",borderRadius:10,
          color:"#fff",padding:"0 14px",cursor:"pointer",fontFamily:"inherit",
          fontSize:15,fontWeight:600,display:"flex",alignItems:"center",gap:4,
          whiteSpace:"nowrap",flexShrink:0}}>
          <Ico name="plus" size={16} color="#fff" stroke={2.4}/> Add
        </button>
      </div>

      {/* Repetir o gasto no cartão dos próximos meses */}
      <div style={{marginBottom:14}}>
        <RepeatControl repeat={repeat} setRepeat={setRepeat} mode={repeatMode} setMode={setRepeatMode}
          count={repeatCount} setCount={setRepeatCount} monthIdx={monthIdx}
          includeCurrent amount={parseFloat(newCharge)||0}/>
      </div>

      {/* Botão "Ver gastos" (abre progresso + lista de gastos) */}
      <ToggleBtn open={!collapsed} onClick={()=>setCollapsed(c=>!c)} label="Ver gastos"/>

      {!collapsed && (<div style={{marginTop:16}}>
        {/* Lista de gastos: pontuais (agrupados por categoria) e parcelados (com nº da parcela) */}
        {charges.length>0&&(() => {
          // Linha de um lançamento individual, com editar/excluir (ou modo edição)
          const ItemRow = ({ c, label, indent }) => editId===c.id ? (
            <div style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) 96px auto auto",gap:8,alignItems:"center",
              padding:"9px 0",paddingLeft:indent?14:0,borderTop:`1px solid ${C.border}`}}>
              <input value={editCat} onChange={e=>setEditCat(e.target.value)} placeholder="Categoria"
                style={inp({padding:"8px 10px",fontSize:15,minWidth:0})}/>
              <input type="number" inputMode="decimal" value={editVal} onChange={e=>setEditVal(e.target.value)}
                placeholder="Valor" style={inp({padding:"8px 10px",fontSize:15,minWidth:0})}/>
              <RoundBtn icon="check" color={C.green} onClick={saveEdit} title="Salvar"/>
              <RoundBtn icon="xmark" color={C.textDim} onClick={()=>setEditId(null)} title="Cancelar"/>
            </div>
          ) : (
            <div style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) auto auto auto",alignItems:"center",gap:8,
              padding:"9px 0",paddingLeft:indent?14:0,borderTop:`1px solid ${C.border}`}}>
              <div style={{minWidth:0}}>
                <div style={{fontSize:indent?15:16,color:C.text,wordBreak:"break-word"}}>{label}</div>
                <div style={{fontSize:12,color:C.textDim,marginTop:2}}>
                  {c.date}{c.count>1 ? ` · ${c.count} lançamentos somados (antigos)` : ""}
                </div>
              </div>
              <div className="num" style={{textAlign:"right",fontSize:indent?15:16,fontWeight:600,color:C.text,whiteSpace:"nowrap"}}>{fmt(c.value)}</div>
              <RoundBtn icon="pencil" color={C.blue} onClick={()=>startEdit(c)} title="Editar"/>
              <RoundBtn icon="xmark" color={C.red} onClick={()=>removeCharge(c.id)} title="Excluir"/>
            </div>
          );

          // Pontuais: agrupados por categoria (mesma categoria = um grupo)
          const infos = Object.fromEntries(charges.map(c=>[c.id, seriesInfo(c)]));
          const pontuais = charges.filter(c=>!infos[c.id]);
          const grupos = {};
          pontuais.forEach(c=>{
            const k=normCat(c.category);
            (grupos[k] ??= {key:k, nome:(c.category||"Sem categoria").trim(), itens:[], total:0, qtd:0});
            grupos[k].itens.push(c); grupos[k].total+=c.value; grupos[k].qtd+=(c.count||1);
          });
          const listaGrupos = Object.values(grupos).sort((x,y)=>y.total-x.total);
          const totalPontuais = pontuais.reduce((s,c)=>s+c.value,0);

          // Agendados (recorrentes/parcelados): cada um aparece com o número da parcela (ex.: 2/5)
          const parcelados = charges.filter(c=>infos[c.id]).sort((x,y)=>y.value-x.value);
          const totalParcelados = parcelados.reduce((s,c)=>s+c.value,0);

          const Titulo = ({txt,val}) => (
            <div style={{display:"flex",justifyContent:"space-between",padding:"14px 0 6px",fontSize:13,color:C.textDim}}>
              <span>{txt}</span><span className="num">{fmt(val)}</span>
            </div>
          );

          return (
            <div>
              {listaGrupos.length>0 && (<>
                <Titulo txt="Pontuais" val={totalPontuais}/>
                {listaGrupos.map(g=>{
                  const aberto = openCat===g.key;
                  return (
                    <div key={g.key}>
                      {/* Linha da categoria: toque para abrir os lançamentos dela */}
                      <div className="row-hover" onClick={()=>setOpenCat(aberto?null:g.key)}
                        style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) auto 20px",alignItems:"center",gap:10,
                          padding:"11px 0",borderTop:`1px solid ${C.border}`,cursor:"pointer"}}>
                        <div style={{minWidth:0}}>
                          <div style={{fontSize:16,color:C.text,wordBreak:"break-word"}}>{g.nome}</div>
                          <div style={{fontSize:12,color:C.textDim,marginTop:2}}>
                            {g.qtd} lançamento{g.qtd!==1?"s":""} · toque para {aberto?"fechar":"ver"}
                          </div>
                        </div>
                        <div className="num" style={{textAlign:"right",fontSize:16,fontWeight:600,color:C.text,whiteSpace:"nowrap"}}>{fmt(g.total)}</div>
                        <Ico name={aberto?"up":"down"} size={16} color={C.textDim}/>
                      </div>
                      {/* Lançamentos individuais da categoria */}
                      {aberto && [...g.itens].sort((x,y)=>parseBR(y.date)-parseBR(x.date)).map(c=>(
                        <ItemRow key={c.id} c={c} label={c.category||"Sem categoria"} indent/>
                      ))}
                    </div>
                  );
                })}
              </>)}

              {parcelados.length>0 && (<>
                <Titulo txt="Agendados" val={totalParcelados}/>
                {parcelados.map(c=>(
                  <ItemRow key={c.id} c={c} label={`${c.category||"Sem categoria"} · ${infos[c.id].n}/${infos[c.id].of}`}/>
                ))}
              </>)}

              <div style={{padding:"12px 0 0",borderTop:`1px solid ${C.border}`,
                display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                <span style={{fontSize:15,color:C.textDim}}>Total cartão</span>
                <span className="num" style={{fontSize:17,fontWeight:700,color:C.text}}>{fmt(totalCharges)}</span>
              </div>
            </div>
          );
        })()}
      </div>)}

      {/* Pergunta ao editar/apagar um gasto agendado: só este ou a série inteira */}
      {seriesAsk && (
        <DeleteSheet name={seriesAsk.c.category}
          title={`“${seriesAsk.c.category}” é um gasto agendado (${seriesInfo(seriesAsk.c)?.of} parcelas).`}
          oneLabel={seriesAsk.tipo==="del" ? "Apagar só esta parcela" : "Alterar só esta parcela"}
          seriesLabel={seriesAsk.tipo==="del" ? "Apagar a série inteira" : "Alterar a série inteira"}
          color={seriesAsk.tipo==="del" ? C.red : C.blue}
          onOne={()=>answerSeries(false)} onSeries={()=>answerSeries(true)} onCancel={()=>setSeriesAsk(null)}/>
      )}
    </div>
  );
}

// ─── Contador de lançamentos (cabeçalho dos blocos) ──────────────────────────
// Mostra quantas linhas já foram realizadas sobre o total do bloco no mês
// (ex.: "3/10 recebidas") e, embaixo, quantas ainda estão só planejadas.
function CountBadge({ items, color, verbo }) {
  const total = (items||[]).length;
  const feitos = (items||[]).filter(e=>e.actual!=null).length;   // linhas com realizado
  const pend = total - feitos;                                     // linhas só planejadas
  return (
    <div style={{textAlign:"right"}}>
      <div style={{color:C.text,fontSize:17,fontWeight:600,whiteSpace:"nowrap"}}>
        <span className="num" style={{color}}>{feitos}/{total}</span>{" "}
        <span style={{fontSize:13,fontWeight:400,color:C.textDim}}>{verbo}</span>
      </div>
      <div style={{fontSize:13,color:pend>0?C.orange:C.textDim,marginTop:1}}>
        {pend>0 ? `${pend} pendente${pend!==1?"s":""}` : total>0 ? "Tudo realizado" : "Sem lançamentos"}
      </div>
    </div>
  );
}

// ─── Botão expandir/recolher ──────────────────────────────────────────────────
// Cápsula azul "tingida" (padrão de botão secundário do iOS) com seta
function ToggleBtn({ open, onClick, label }) {
  return (
    <button onClick={onClick} className="btn-hover"
      style={{background:C.blueDim,border:"none",borderRadius:99,
      color:C.blue,padding:"7px 14px 7px 11px",cursor:"pointer",fontSize:15,fontWeight:600,fontFamily:"inherit",
      display:"inline-flex",alignItems:"center",gap:5}}>
      <Ico name={open?"up":"down"} size={15} color={C.blue} stroke={2.4}/>
      {open?"Recolher":label}
    </button>
  );
}

// ─── Cabeçalho de seção dos blocos (Receitas, Despesas, Reservas) ─────────────
function SectionHead({ icon, color, title, right, open, onToggle, toggleLabel }) {
  return (
    <div style={{padding:"16px 16px",borderBottom:open?`1px solid ${C.border}`:"none"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10}}>
        <div style={{display:"flex",alignItems:"center",gap:12}}>
          <IconTile name={icon} color={color}/>
          <span style={{color:C.text,fontSize:17,fontWeight:600}}>{title}</span>
        </div>
        {right}
      </div>
      <div style={{marginTop:12}}><ToggleBtn open={open} onClick={onToggle} label={toggleLabel}/></div>
    </div>
  );
}

// Estado vazio dos blocos (ícone de bandeja + texto)
function EmptyState({ text }) {
  return (
    <div style={{padding:"26px 16px",textAlign:"center",display:"flex",flexDirection:"column",alignItems:"center",gap:8}}>
      <Ico name="tray" size={28} color={C.textFaint} stroke={1.6}/>
      <div style={{color:C.textDim,fontSize:15}}>{text}</div>
    </div>
  );
}

// ─── Reserva Row ──────────────────────────────────────────────────────────────
// Mesmo formato das linhas de Receitas/Despesas: à esquerda monograma + nome
// (e o acumulado do tipo); à direita realizado em destaque, "plan." em cinza
// menor e os botões embaixo.
// row = { name, acum, entries:[lançamentos deste mês desse tipo] }
function ReservaRow({ row, onUpdate, onDelete }) {
  const [editing,setEditing] = useState(false);
  const [lp,setLp] = useState("");
  const [la,setLa] = useState("");
  const e = row.entries[0];                                          // lançamento do mês (se houver)
  const has     = row.entries.length>0;
  const mesAct  = row.entries.reduce((s,x)=>s+(x.actual!=null?x.actual:0),0);
  const mesPlan = row.entries.reduce((s,x)=>s+(x.planned||0),0);
  const pendente = has && row.entries.every(x=>x.actual==null);    // só planejado
  const diff     = has && !pendente ? mesAct-mesPlan : 0;           // realizado vs planejado

  // Editar permite mudar Planejado e Realizado (Realizado em branco = pendente)
  const save = () => {
    const p = parseFloat(lp)||0;
    const a = la!=="" && !isNaN(parseFloat(la)) ? parseFloat(la) : null;
    onUpdate(e.id, {planned:p, actual:a});
    setEditing(false);
  };

  // Modo edição: planejado e realizado do aporte deste mês
  if (editing) return (
    <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"center",padding:"12px 16px",
      background:C.surface+"66",borderTop:`1px solid ${C.border}`}}>
      <span style={{fontSize:16,color:C.text,fontWeight:600,flex:"1 1 100%",display:"flex",alignItems:"center",gap:10}}>
        <Mono name={row.name} color={C.cyan} size={28}/> {row.name}
      </span>
      <input type="number" inputMode="decimal" value={lp} onChange={x=>setLp(x.target.value)}
        placeholder="Planejado" style={inp({flex:"1 1 90px",minWidth:80})}/>
      <input type="number" inputMode="decimal" value={la} onChange={x=>setLa(x.target.value)}
        placeholder="Realizado" style={inp({flex:"1 1 90px",minWidth:80})}/>
      <RoundBtn icon="check" color={C.green} onClick={save} title="Salvar"/>
      <RoundBtn icon="xmark" color={C.textDim} onClick={()=>setEditing(false)} title="Cancelar"/>
    </div>
  );

  return (
    <div className="row-hover" style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(120px,40%)",
      alignItems:"center",gap:10,padding:"12px 16px",borderTop:`1px solid ${C.border}`}}>
      {/* Esquerda: monograma + nome + acumulado do tipo */}
      <div style={{display:"flex",alignItems:"center",gap:12,minWidth:0}}>
        <Mono name={row.name} color={C.cyan}/>
        <div style={{minWidth:0}}>
          <div style={{color:C.text,fontSize:16,wordBreak:"break-word"}}>{row.name}</div>
          <div className="num" style={{fontSize:12,color:C.cyan,marginTop:2}}>acum. {fmt(row.acum)}</div>
        </div>
      </div>

      {/* Direita: realizado em destaque, plan. em cinza menor, botões */}
      <div style={{display:"flex",flexDirection:"column",gap:3,paddingLeft:6,alignItems:"flex-start"}}>
        {!has ? (
          <span style={{color:C.textFaint,fontSize:15}}>—</span>                 // sem aporte neste mês
        ) : pendente ? (
          <span style={{color:C.textDim,fontSize:13,display:"flex",alignItems:"center",gap:4}}>
            <Ico name="clock" size={14} color={C.textDim}/> Pendente        {/* planejado, ainda não realizado */}
          </span>
        ) : (
          <div style={{display:"flex",flexDirection:"column",gap:1}}>
            <span className="num" style={{color:C.cyan,fontWeight:600,fontSize:16}}>{fmt(mesAct)}</span>
            {/* Diferença vs plano: aplicar mais é bom (verde), menos é ruim (vermelho) */}
            {diff!==0 && (
              <span className="num" style={{fontSize:12,color:diff>0?C.green:C.red}}>
                {diff>0?"▲":"▼"} {fmt(Math.abs(diff))}
              </span>
            )}
          </div>
        )}
        {has && mesPlan>0 && (
          <span className="num" style={{fontSize:12,color:C.textDim}}>plan. {fmt(mesPlan)}</span>
        )}
        {has && (
          <div style={{display:"flex",gap:8,alignItems:"center",marginTop:4,flexWrap:"wrap"}}>
            {/* Realizar: confirma o planejado como aplicado (passa a acumular) */}
            {pendente && (
              <RoundBtn icon="check" color={C.green} title="Confirmar"
                onClick={()=>onUpdate(row.entries.map(x=>x.id), x=>({actual:x.planned||0}))}/>
            )}
            {row.entries.length===1 && (
              <RoundBtn icon="pencil" color={C.blue} title="Editar"
                onClick={()=>{setLp(e.planned??"");setLa(e.actual??"");setEditing(true);}}/>
            )}
            <RoundBtn icon="xmark" color={C.red} title="Excluir" onClick={()=>onDelete(row.entries.map(x=>x.id))}/>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Reserva Block ────────────────────────────────────────────────────────────
// reserveAcum: saldo acumulado por tipo até este mês (vem do App, cruzando anos)
function ReservaBlock({ monthData, reserveAcum, onUpdate, onDelete, monthLabel }) {
  const [open,setOpen] = useState(false);   // bloco começa recolhido
  const entries = monthData.reservas||[];

  // Junta os tipos que têm saldo acumulado com os que têm aporte neste mês
  const rowsMap = new Map();
  Object.entries(reserveAcum||{}).forEach(([k,v])=>rowsMap.set(k,{key:k,name:v.name,acum:v.acum,entries:[]}));
  entries.forEach(e=>{
    const k = normCat(e.desc);
    const r = rowsMap.get(k) || {key:k,name:(e.desc||"").trim(),acum:0,entries:[]};
    rowsMap.set(k,{...r,entries:[...r.entries,e]});
  });
  const rows = [...rowsMap.values()]
    .filter(r=>Math.round(r.acum)!==0 || r.entries.length>0)   // esconde tipos zerados sem aporte
    .sort((a,b)=>b.acum-a.acum);

  const grid = "minmax(0,1fr) minmax(120px,40%)";

  return (
    <div style={{background:C.card,borderRadius:22,overflow:"hidden",marginBottom:16}}>
      <SectionHead icon="bank" color={C.cyan} title="Reservas"
        right={<CountBadge items={entries} color={C.cyan} verbo="realizadas"/>}
        open={open} onToggle={()=>setOpen(o=>!o)} toggleLabel="Ver reservas"/>

      {!open ? null : rows.length===0 ? (
        <EmptyState text="Nenhuma reserva. Use “Adicionar lançamento” › Reserva."/>
      ) : (<>
        {/* Cabeçalho das colunas */}
        <div style={{display:"grid",gridTemplateColumns:grid,gap:10,padding:"10px 16px 8px",
          fontSize:13,color:C.textDim}}>
          <span>Item</span><span style={{paddingLeft:6}}>Realizado</span>
        </div>
        {rows.map(r=>(
          <ReservaRow key={r.key} row={r} onUpdate={onUpdate} onDelete={onDelete}/>
        ))}
      </>)}
    </div>
  );
}

// ─── Month Panel ──────────────────────────────────────────────────────────────
function MonthPanel({ monthData, monthIdx, year, onUpdateMonth, cumPlanned, cumActual, allYearData, onUpdateYear,
                      nextMonthData, nextLabel, onSyncCC, recentCats, reserveAcum, onAddCharge, onDeleteSeries, onCCSeries }) {
  // Exclusão pendente de um lançamento recorrente: {type, ids, list}
  const [delReq,setDelReq] = useState(null);
  const isMobile = useIsMobile();
  const [desc,setDesc]       = useState("");
  const [val,setVal]         = useState("");
  const [addType,setAddType] = useState("receita");
  const [showAdd,setShowAdd] = useState(false);
  const [repeat,setRepeat]   = useState(false);
  const [repeatMode,setRepeatMode] = useState("months"); // "months" | "forever"
  const [repeatCount,setRepeatCount] = useState(3);

  const stats    = calcMonthForDisplay(monthData, year, monthIdx);
  const expPct   = stats.tPE>0?(stats.tAE/stats.tPE)*100:0;
  const alertColor = pctColor(expPct, false);   // ícone do painel segue as despesas do mês

  const add = () => {
    if(!desc||!val) return;
    const v   = parseFloat(val);
    const key = KEY[addType];

    // Cria o lançamento para o mês m.
    // Todos os tipos (inclusive Reserva) entram só como PLANEJADOS (actual:null).
    // A reserva só acumula quando for realizada (botão ✓ ou ✎ no bloco Reservas).
    // seriesId: liga todas as cópias de um lançamento repetido (para apagar a recorrência)
    const seriesId = repeat ? uid() : undefined;
    const mkEntry = (m) => ({
      id:uid(), desc:desc.trim(), planned:v, recurrent:repeat, actual:null,
      ...(seriesId ? {seriesId} : {}),
    });

    // Coloca o lançamento no mês; reservas do mesmo tipo são somadas numa linha só
    const put = (monthObj, m) => {
      const mo = {...emptyMonth(), ...(monthObj||{})};
      const e  = mkEntry(m);
      mo[key] = addType==="reserva" ? pushReserva(mo[key], e) : [...(mo[key]||[]), e];
      return mo;
    };

    // Build updated year to apply repetition
    const updatedYear = { months: {...allYearData.months} };

    // Always add to current month
    updatedYear.months[monthIdx] = put(updatedYear.months[monthIdx], monthIdx);

    // Apply to future months if repeat
    if(repeat) {
      const maxMonth = repeatMode==="forever" ? 11 : Math.min(monthIdx + repeatCount, 11);
      for(let m = monthIdx+1; m <= maxMonth; m++){
        updatedYear.months[m] = put(updatedYear.months[m], m);
      }
    }

    onUpdateYear(updatedYear);
    setDesc(""); setVal(""); setRepeat(false); setRepeatCount(3); setShowAdd(false);
  };

  // Editar/excluir funcionam para receita, despesa e reserva
  // id pode ser um id ou uma lista de ids; ch pode ser um objeto ou uma função (lançamento → mudanças)
  const updEntry=(type,id,ch)=>{
    const k=KEY[type];
    const ids=Array.isArray(id)?id:[id];
    onUpdateMonth({...monthData,[k]:(monthData[k]||[]).map(e=>
      ids.includes(e.id) ? {...e,...(typeof ch==="function"?ch(e):ch)} : e)});
  };
  const delEntry=(type,id)=>{
    const k=KEY[type];
    const ids=Array.isArray(id)?id:[id];   // reserva pode excluir vários de uma vez
    onUpdateMonth({...monthData,[k]:(monthData[k]||[]).filter(e=>!ids.includes(e.id))});
  };

  // Ao excluir: se for recorrente, pergunta (só este / este e os próximos); senão apaga direto
  const requestDelete=(type,id)=>{
    const ids=Array.isArray(id)?id:[id];
    const list=(monthData[KEY[type]]||[]).filter(e=>ids.includes(e.id));
    if(list.some(e=>e.recurrent)) setDelReq({type,ids,list});
    else delEntry(type,ids);
  };

  // Sugestões de tipo de reserva: padrão + tipos já usados
  const reservaTypes = [...new Set([...CATS.reserva, ...Object.values(reserveAcum||{}).map(r=>r.name)])];
  const typeLabel = {receita:"esta receita", despesa:"esta despesa", reserva:"esta reserva"}[addType];

  const remainingMonths = 11 - monthIdx;
  // Blocos Receitas/Despesas começam recolhidos
  const [openTbl,setOpenTbl] = useState({receita:false, despesa:false});
  const toggleTbl = t => setOpenTbl(o=>({...o,[t]:!o[t]}));

  return (
    <div className="fade-up">
      {/* Credit Card Widget - always at the top */}
      {/* Folha de ações para excluir lançamento recorrente */}
      {delReq && (
        <DeleteSheet name={delReq.list[0]?.desc||""}
          onOne={()=>{ delEntry(delReq.type,delReq.ids); setDelReq(null); }}
          onSeries={()=>{ onDeleteSeries(delReq.type,delReq.list,year,monthIdx); setDelReq(null); }}
          onCancel={()=>setDelReq(null)}/>
      )}

      <CreditCardWidget monthData={monthData} year={year} monthIdx={monthIdx} onAddCharge={onAddCharge}
        nextMonthData={nextMonthData} nextLabel={nextLabel} onSyncCC={onSyncCC}
        recentCats={recentCats}
        yearMonths={allYearData?.months||{}} onCCSeries={onCCSeries}/>

      <BalanceHero planned={stats.planned} actual={stats.actual}
        cumPlanned={cumPlanned} cumActual={cumActual} monthLabel={MONTHS[monthIdx]}
        reserveAcum={reserveAcum} monthReservas={monthData.reservas||[]}/>

      {/* Painel de Controle */}
      <div style={{...glassCard(null,{marginBottom:16})}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:18,gap:10}}>
          <div style={{display:"flex",alignItems:"center",gap:12}}>
            {/* Ícone muda de cor conforme o gasto do mês */}
            <IconTile name={Math.round(expPct)>100?"alert":"check"} color={alertColor}/>
            <div>
              <div style={{fontSize:17,color:C.text,fontWeight:600}}>Painel de Controle</div>
              <div style={{fontSize:13,color:C.textDim}}>{MONTHS_FULL[monthIdx]}</div>
            </div>
          </div>
          <StatusPill actual={stats.tAE} planned={stats.tPE} isReceita={false}/>
        </div>
        <ProgressBar actual={stats.tAE} planned={stats.tPE} label="Despesas" ico="expense" isReceita={false}/>
        <ProgressBar actual={stats.tAR} planned={stats.tPR} label="Receitas" ico="income" isReceita={true}/>
        {/* Reservas do mês: realizado × planejado (mais é melhor, como receita) */}
        <ProgressBar actual={stats.tAV} planned={stats.tPV} label="Reservas" ico="bank" isReceita={true}/>
        {/* Saldo do mês no painel = Receitas − Despesas (realizado × planejado do mês) */}
        <ProgressBar actual={stats.tAR-stats.tAE} planned={stats.tPR-stats.tPE} label="Saldo do mês" ico="calendar" isReceita={true} alwaysShow/>
      </div>

      {/* Adicionar lançamento */}
      {!showAdd ? (
        <button onClick={()=>setShowAdd(true)} className="btn-hover"
          style={{width:"100%",padding:"15px",background:C.card,border:"none",borderRadius:16,
          color:C.blue,fontSize:17,fontWeight:500,cursor:"pointer",
          fontFamily:"inherit",display:"flex",alignItems:"center",justifyContent:"center",gap:8,
          marginBottom:16}}>
          <Ico name="plus" size={18} color={C.blue} stroke={2.4}/> Adicionar Lançamento
        </button>
      ) : (
        <div style={{...glassCard(null,{marginBottom:16})}} className="fade-up">

          {/* Cabeçalho do formulário: Cancelar · título · (vazio), como uma folha do iOS */}
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:16}}>
            <button onClick={()=>{setShowAdd(false);setRepeat(false);}} className="btn-hover"
              style={{background:"none",border:"none",color:C.blue,fontSize:16,cursor:"pointer",padding:0,fontFamily:"inherit"}}>
              Cancelar
            </button>
            <span style={{fontSize:17,color:C.text,fontWeight:600}}>Novo Lançamento</span>
            <span style={{width:62}}/>
          </div>

          {/* Tipo: controle segmentado (Receita / Despesa / Reserva) */}
          <div style={{display:"flex",background:C.surface,borderRadius:9,padding:2,marginBottom:14}}>
            {[["receita","Receita"],["despesa","Despesa"],["reserva","Reserva"]].map(([v,l])=>(
              <button key={v} onClick={()=>setAddType(v)}
                style={{flex:1,border:"none",cursor:"pointer",borderRadius:7,padding:"7px 0",fontFamily:"inherit",
                  fontSize:14,fontWeight:addType===v?600:400,
                  background:addType===v?"#636366":"transparent",color:C.text,transition:"background .2s"}}>
                {l}
              </button>
            ))}
          </div>

          {/* Descrição + valor */}
          <div className="add-form-row" style={{display:"flex",gap:10,flexWrap:"wrap",marginBottom:14}}>
            <div style={{display:"flex",flexDirection:"column",gap:6,flex:1,minWidth:140}}>
              <label style={{fontSize:13,color:C.textDim}}>Descrição</label>
              <div style={{display:"flex",alignItems:"center",gap:10,background:C.surface,borderRadius:10,padding:"0 10px"}}>
                {desc && <Mono name={desc} color={addType==="receita"?C.green:addType==="despesa"?C.red:C.cyan} size={26}/>}
                <input list={`nc-${addType}`} value={desc} onChange={e=>setDesc(e.target.value)}
                  placeholder={addType==="reserva"?"Ex: CDB, Amortização...":"Ex: Salário, Nubank..."}
                  style={{background:"transparent",border:"none",outline:"none",color:C.text,
                    fontSize:16,fontFamily:"inherit",padding:"11px 2px",flex:1,minWidth:0}}/>
                <datalist id={`nc-${addType}`}>
                  {(addType==="reserva" ? reservaTypes : CATS[addType]).map(c=><option key={c} value={c}/>)}
                </datalist>
              </div>
            </div>

            <div style={{display:"flex",flexDirection:"column",gap:6}}>
              <label style={{fontSize:13,color:C.textDim}}>Valor planejado</label>
              <input type="number" inputMode="decimal" value={val} onChange={e=>setVal(e.target.value)}
                placeholder="R$ 0,00" style={inp({width:160})}
                onKeyDown={e=>e.key==="Enter"&&!repeat&&add()}/>
            </div>
          </div>

          {/* Repetir: linha com chave (switch) do iOS */}
          <div style={{marginBottom:16}}>
            <RepeatControl repeat={repeat} setRepeat={setRepeat} mode={repeatMode} setMode={setRepeatMode}
              count={repeatCount} setCount={setRepeatCount} monthIdx={monthIdx}/>
          </div>

          {/* Ação principal: botão azul preenchido de largura total */}
          <button onClick={add} className="btn-hover"
            style={{width:"100%",background:C.blue,border:"none",borderRadius:12,
            color:"#fff",padding:"13px",cursor:"pointer",fontFamily:"inherit",
            fontSize:17,fontWeight:600}}>
            {repeat?"Adicionar e Repetir":"Adicionar"}
          </button>
        </div>
      )}

      {/* Tabelas de Receitas e Despesas */}
      <div className="tables-grid" style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:16,marginBottom:16,alignItems:"start"}}>
        {[
          {type:"receita",label:"Receitas",ico:"income",items:[...monthData.receitas].sort((a,b)=>(b.actual??b.planned)-(a.actual??a.planned)),color:C.green},
          {type:"despesa",label:"Despesas",ico:"expense",items:[...monthData.despesas].sort((a,b)=>(b.actual??b.planned)-(a.actual??a.planned)),color:C.red},
        ].map(({type,label,ico,items,color})=>(
          <div key={type} style={{background:C.card,borderRadius:22,overflow:"hidden",minWidth:0}}>
            {/* Cabeçalho: contador de linhas realizadas; botão "Ver ..." embaixo */}
            <SectionHead icon={ico} color={color} title={label}
              right={<CountBadge items={items} color={color} verbo={type==="receita"?"recebidas":"gastas"}/>}
              open={openTbl[type]} onToggle={()=>toggleTbl(type)} toggleLabel={`Ver ${label.toLowerCase()}`}/>
            {/* Tabela só aparece com o bloco aberto */}
            {openTbl[type] && <table className="entry-table" style={{width:"100%",borderCollapse:"collapse",tableLayout:"fixed"}}>
              <colgroup>
                <col className="entry-col-item" style={{width:"36%"}}/><col className="entry-col-plan" style={{width:"20%"}}/>
                <col className="entry-col-real" style={{width:"25%"}}/><col className="entry-col-status" style={{width:"19%"}}/>
              </colgroup>
              <thead>
                <tr>
                  {[["Item",""],["Planejado","col-planejado"],["Realizado",""],["Status","col-status"]].map(([h,cls],i)=>(
                    <th key={h} className={cls} style={{padding:i===0?"10px 16px 8px":"10px 8px 8px",textAlign:"left",fontSize:13,
                      color:C.textDim,fontWeight:400}}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {items.length===0 && (
                  <tr><td colSpan={4}><EmptyState text="Nenhum lançamento"/></td></tr>
                )}
                {items.map(entry=>(
                  <EntryRow key={entry.id} entry={entry} type={type}
                    onUpdate={(id,ch)=>updEntry(type,id,ch)}
                    onDelete={id=>requestDelete(type,id)}/>
                ))}
              </tbody>
            </table>}
          </div>
        ))}
      </div>

      {/* Reservas: abaixo de Receitas/Despesas, com saldo acumulado por tipo */}
      <ReservaBlock monthData={monthData} reserveAcum={reserveAcum} monthLabel={MONTHS[monthIdx]}
        onUpdate={(id,ch)=>updEntry("reserva",id,ch)}
        onDelete={ids=>requestDelete("reserva",ids)}/>

    </div>
  );
}

// ─── Annual View ──────────────────────────────────────────────────────────────
// allData: todos os anos (para o Saldo em Conta e o Planejado acum. cruzarem a virada do ano)
function AnnualView({ yearData, year, allData }) {
  const isMobile = useIsMobile();
  const [showResumo,setShowResumo] = useState(false);   // Resumo Mensal começa fechado

  const rows = MONTHS.map((m,i)=>{
    const s=calcMonthForDisplay(yearData.months[i]||emptyMonth(), year, i);
    return {...s,m,i};
  });

  // ── Totais do ano: realizado até agora × planejado ──
  // "Período" = meses já iniciados (passados + corrente). Ano passado: os 12; ano futuro: nenhum.
  const isPast = i => !isFutureMonth(year,i);
  const sum = (fn, filter=()=>true) => rows.filter(r=>filter(r.i)).reduce((s,r)=>s+(fn(r)||0),0);
  const metrics = [
    // goodIfAbove: receita e reserva são boas acima do plano; despesa é boa abaixo
    { key:"rec", label:"Receitas", ico:"income", color:C.green, goodIfAbove:true,
      real:sum(r=>r.tAR), planAno:sum(r=>r.tPR), planPeriodo:sum(r=>r.tPR,isPast) },
    { key:"desp", label:"Despesas", ico:"expense", color:C.red, goodIfAbove:false,
      real:sum(r=>r.tAE), planAno:sum(r=>r.tPE), planPeriodo:sum(r=>r.tPE,isPast) },
    { key:"res", label:"Reservas", ico:"bank", color:C.cyan, goodIfAbove:true,
      real:sum(r=>r.tAV), planAno:sum(r=>r.tPV), planPeriodo:sum(r=>r.tPV,isPast) },
  ];

  // ── Gráfico Saldo Acumulado ──
  // Acum. Plan. = Planejado acum. de cada mês (igual ao card "Saldo em Conta")
  // Acum. Real. = Saldo em Conta de cada mês; meses futuros ficam vazios (null)
  const areaData = rows.map(r=>{
    const c = calcCumulativeAll(allData, year, r.i);
    return { name:r.m,
      "Acum. Plan.": Math.round(c.cumPlanned),
      "Acum. Real.": isFutureMonth(year,r.i) ? null : Math.round(c.cumActual) };
  });

  // ── Acumulado de categorias do cartão de crédito ──
  const ccByCategory={};
  for(let i=0;i<12;i++){
    const charges=(yearData.months[i]||emptyMonth()).ccCharges||[];
    charges.forEach(c=>{
      const cat=c.category||"Sem categoria";
      ccByCategory[cat]=(ccByCategory[cat]||0)+c.value;
    });
  }
  const ccTotal=Object.values(ccByCategory).reduce((s,v)=>s+v,0);
  const ccCats=Object.entries(ccByCategory)
    .sort((a,b)=>b[1]-a[1])
    .map(([cat,val])=>({cat,val,pct:ccTotal>0?((val/ccTotal)*100):0}));
  // Cores do sistema iOS para as categorias do cartão
  const catColors=[C.blue,C.purple,C.orange,C.yellow,"#ff375f",C.green,C.cyan,"#5e5ce6","#ac8e68","#30b0c7"];
  // Título de cartão no padrão iOS (ícone + título)
  const CardTitle = ({icon,color,children,right}) => (
    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,marginBottom:14,flexWrap:"wrap"}}>
      <div style={{display:"flex",alignItems:"center",gap:12}}>
        <IconTile name={icon} color={color}/>
        <span style={{fontSize:17,color:C.text,fontWeight:600}}>{children}</span>
      </div>
      {right}
    </div>
  );

  return (
    <div className="fade-up">
      {/* ── Bloco único: Receitas, Despesas e Reservas (realizado × planejado) ── */}
      <div style={{...glassCard(null,{marginBottom:16})}}>
        <CardTitle icon="trend" color={C.green}>Realizado no ano · {year}</CardTitle>
        {/* 3 colunas no computador, empilhado no celular */}
        <div style={{display:"grid",gridTemplateColumns:isMobile?"1fr":"repeat(3,minmax(0,1fr))",gap:isMobile?0:16}}>
          {metrics.map((m,idx)=>{
            const pctAno = m.planAno>0 ? (m.real/m.planAno)*100 : 0;          // % atingido do ano
            // Dentro do plano para o período até agora?
            const semPlano = m.planPeriodo<=0;
            const ok = semPlano || (m.goodIfAbove ? m.real>=m.planPeriodo : m.real<=m.planPeriodo);
            return (
              <div key={m.key} style={{
                padding:isMobile?"14px 0":"4px 0",
                borderTop:isMobile&&idx>0?`1px solid ${C.border}`:"none",
                borderLeft:!isMobile&&idx>0?`1px solid ${C.border}`:"none",
                paddingLeft:!isMobile&&idx>0?16:0}}>
                <div style={{fontSize:15,color:C.textDim,marginBottom:4,display:"flex",alignItems:"center",gap:6}}>
                  <Ico name={m.ico} size={15} color={m.color}/> {m.label}
                </div>
                {/* Realizado até agora em destaque */}
                <div className="card-value num" style={{fontSize:30,fontWeight:700,lineHeight:1.1,color:C.text,letterSpacing:-0.3}}>
                  {fmt(m.real)}
                </div>
                {/* Planejado no ano + % atingido + sinal do período */}
                <div style={{fontSize:14,color:C.textDim,marginTop:6,display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
                  <span>Planejado ano <span className="num" style={{color:C.textMid}}>{fmt(m.planAno)}</span></span>
                  <span className="num" style={{color:m.planAno>0?pctColor(pctAno,m.goodIfAbove):C.textDim,fontWeight:600,whiteSpace:"nowrap",
                    display:"inline-flex",alignItems:"center",gap:4}}
                    title={`Planejado até agora: ${fmt(m.planPeriodo)}`}>
                    ({pctAno.toFixed(0)}%)
                    {/* Sinal: dentro (✓ verde) ou fora (! vermelho) do planejado para o período */}
                    {!semPlano && <Ico name={ok?"check":"alert"} size={14} color={ok?C.green:C.red} stroke={2.4}/>}
                  </span>
                </div>
                {/* Referência do período, para entender o sinal */}
                {!semPlano && (
                  <div className="num" style={{fontSize:12,color:C.textFaint,marginTop:3}}>
                    plan. até agora {fmt(m.planPeriodo)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* ── Saldo Acumulado (gráfico) ── */}
      <div style={{...glassCard(null,{marginBottom:16})}}>
        <CardTitle icon="chart" color={C.purple}>Saldo Acumulado</CardTitle>
        <ResponsiveContainer width="100%" height={200}>
          <AreaChart data={areaData} margin={{top:4,right:4,left:0,bottom:0}}>
            <defs>
              <linearGradient id="gP" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor={C.blue} stopOpacity={0.18}/><stop offset="95%" stopColor={C.blue} stopOpacity={0}/>
              </linearGradient>
              <linearGradient id="gA" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor={C.purple} stopOpacity={0.25}/><stop offset="95%" stopColor={C.purple} stopOpacity={0}/>
              </linearGradient>
            </defs>
            <CartesianGrid vertical={false} stroke={C.border} strokeOpacity={0.6}/>
            <XAxis dataKey="name" tick={isMobile?false:{fill:C.textDim,fontSize:12}} axisLine={false} tickLine={false}/>
            <YAxis tick={{fill:C.textDim,fontSize:11}} tickFormatter={fmtK} axisLine={false} tickLine={false} width={44}/>
            <ReferenceLine y={0} stroke={C.textFaint}/>
            {/* Tooltip ignora meses futuros sem "Acum. Real." */}
            <Tooltip formatter={v=>v==null?"—":fmt(v)} cursor={{stroke:C.textFaint}}
              contentStyle={{background:"#2c2c2e",border:"none",borderRadius:12,fontSize:13,color:C.text}}
              labelStyle={{color:C.textDim}}/>
            <Legend iconType="circle" iconSize={8} wrapperStyle={{fontSize:13,color:C.textDim}}/>
            <Area type="monotone" dataKey="Acum. Plan." stroke={C.blue} fill="url(#gP)" strokeWidth={2} strokeDasharray="4 4" dot={false}/>
            {/* connectNulls=false: a linha termina no mês corrente */}
            <Area type="monotone" dataKey="Acum. Real." stroke={C.purple} fill="url(#gA)" strokeWidth={2.5}
              dot={{r:3,fill:C.purple,strokeWidth:0}} connectNulls={false}/>
          </AreaChart>
        </ResponsiveContainer>
      </div>

      {/* ── Resumo Mensal: fechado por padrão, abre com "Ver mais" ── */}
      <div style={{background:C.card,borderRadius:22,overflow:"hidden"}}>
        <div style={{padding:"16px 16px",borderBottom:showResumo?`1px solid ${C.border}`:"none"}}>
          <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:12}}>
            <IconTile name="list" color={C.orange}/>
            <span style={{fontSize:17,color:C.text,fontWeight:600}}>Resumo Mensal</span>
          </div>
          <ToggleBtn open={showResumo} onClick={()=>setShowResumo(s=>!s)} label="Ver mais"/>
        </div>
        {showResumo && (
          // Tabela sem largura mínima: cabe na tela do celular (nome do mês abreviado)
          <table style={{width:"100%",borderCollapse:"collapse",tableLayout:"auto"}}>
            <thead>
              <tr>
                {["Mês","Saldo Real.","Despesas"].map((h,i)=>(
                  <th key={h} style={{padding:i===0?"10px 16px 8px":"10px 8px 8px",textAlign:"left",fontSize:13,
                    color:C.textDim,fontWeight:400,whiteSpace:"nowrap"}}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r,i)=>{
                const isFuture = isFutureMonth(year, i);
                // Saldo Real. = Receitas realizadas − Despesas realizadas (sem reservas)
                const saldoReal = r.tAR - r.tAE;
                const colVal  = isFuture ? C.textFaint : (saldoReal>=0 ? C.green : C.red);
                return (
                  <tr key={i} className="row-hover" style={{borderTop:`1px solid ${C.border}`,
                    opacity: isFuture ? 0.5 : 1}}>
                    <td style={{padding:"12px 16px",color:isFuture?C.textDim:C.text,fontSize:16,whiteSpace:"nowrap"}}>
                      {isMobile?MONTHS[i]:MONTHS_FULL[i]}
                      {isFuture && <span style={{fontSize:12,color:C.textFaint,marginLeft:6}}>planejado</span>}
                    </td>
                    <td className="num" style={{padding:"12px 8px",fontSize:16,fontWeight:600,color:colVal,whiteSpace:"nowrap"}}>{fmt(saldoReal)}</td>
                    <td style={{padding:"12px 16px 12px 8px"}}>
                      {isFuture
                        ? <span style={{color:C.textFaint,fontSize:13}}>—</span>
                        : r.tPE>0
                          ? <StatusPill actual={r.tAE} planned={r.tPE} isReceita={false}/>
                          : <span style={{color:C.textFaint,fontSize:13}}>—</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* ── Acumulado por Categoria — Cartão de Crédito ── */}
      {ccCats.length>0&&(
        <div style={{...glassCard(null,{marginTop:16})}}>
          <CardTitle icon="card" color={C.blue}
            right={<span className="num" style={{fontSize:17,fontWeight:600,color:C.text}}>{fmt(ccTotal)}</span>}>
            Cartão por categoria
          </CardTitle>
          <div style={{display:"flex",flexDirection:"column",gap:14}}>
            {ccCats.map(({cat,val,pct},idx)=>{
              const color=catColors[idx%catColors.length];
              return (
                <div key={cat}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",marginBottom:6,gap:10}}>
                    <div style={{display:"flex",alignItems:"center",gap:8,minWidth:0}}>
                      <div style={{width:8,height:8,borderRadius:4,background:color,flexShrink:0}}/>
                      <span style={{fontSize:15,color:C.text,wordBreak:"break-word"}}>{cat}</span>
                    </div>
                    <div style={{display:"flex",alignItems:"baseline",gap:10,flexShrink:0}}>
                      <span className="num" style={{fontSize:13,color:C.textDim}}>{pct.toFixed(0)}%</span>
                      <span className="num" style={{fontSize:15,fontWeight:600,color:C.text,minWidth:80,textAlign:"right"}}>
                        {fmt(val)}
                      </span>
                    </div>
                  </div>
                  <div style={{background:C.surface,borderRadius:99,height:6,overflow:"hidden"}}>
                    <div style={{width:`${pct}%`,background:color,height:"100%",borderRadius:99,
                      transition:"width .65s cubic-bezier(.4,0,.2,1)"}}/>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Root ─────────────────────────────────────────────────────────────────────
// Mês que o app abre: a partir do dia 24 (virada do cartão de crédito) abre no mês
// seguinte; em dezembro, vira para janeiro do ano seguinte.
const CC_TURN_DAY = 24;
function openingMonth(d = new Date()) {
  let y = d.getFullYear(), m = d.getMonth();
  if (d.getDate() >= CC_TURN_DAY) { m += 1; if (m > 11) { m = 0; y += 1; } }
  return { y, m };
}

export default function App() {
  const today = new Date();
  const start = openingMonth(today);                  // mês/ano de abertura
  const [view,setView]     = useState("month");
  const [year,setYear]     = useState(start.y);
  const [month,setMonth]   = useState(start.m);
  const [data,setData]     = useState({});
  const [loaded,setLoaded] = useState(false);

  // ─── Proteções contra perda de dados ───────────────────────────────────────
  // 1) Carregamento falhou → o app NÃO grava nada (mostra "Tentar de novo").
  // 2) Nunca grava um conjunto vazio por cima do que está salvo.
  // 3) Queda brusca (dados ficaram com menos da metade do tamanho) → não grava
  //    sozinho: pede confirmação.
  // 4) Outro aparelho gravou depois que este abriu → não sobrescreve: pede para recarregar.
  // 5) A cada gravação guarda uma cópia do dia (id "moneycheck_bkp_AAAA-MM-DD")
  //    e uma cópia no aparelho (localStorage).
  const [loadError,setLoadError] = useState(null);
  const [saveBlock,setSaveBlock] = useState(null);   // "conflito" | "queda" | null
  const skipFirstSave = useRef(true);
  const lastUpdated   = useRef(null);                 // updated_at da versão que este aparelho conhece
  const baseSize      = useRef(0);                    // tamanho (em caracteres) dos dados salvos
  const forceSave     = useRef(false);                // usuário confirmou gravar mesmo com queda
  const BACKUP_KEY = "moneycheck_backup";             // cópia local no aparelho

  const readLocalBackup = () => {
    try { return JSON.parse(localStorage.getItem(BACKUP_KEY)||"null"); } catch { return null; }
  };
  const hasData = d => d && Object.keys(d).length>0;
  const sizeOf  = d => { try { return JSON.stringify(d||{}).length; } catch { return 0; } };

  useEffect(() => {
    async function loadData() {
      const { data: row, error } = await supabase
        .from("app_state")
        .select("data, updated_at")
        .eq("id", "moneycheck")
        .single();

      // Erro real (não é "linha inexistente"): avisa e NÃO libera gravação
      if (error && error.code !== "PGRST116") {
        console.error("Erro ao carregar dados:", error);
        setLoadError(error.message || "Não foi possível carregar os dados.");
        return;
      }

      if (row?.data) setData(row.data);
      lastUpdated.current = row?.updated_at || null;
      baseSize.current    = sizeOf(row?.data);
      setLoaded(true);
    }
    loadData();
  }, []);

  useEffect(() => {
    if (!loaded || saveBlock==="conflito") return;          // só grava depois de carregar; parado se houve conflito
    if (skipFirstSave.current) { skipFirstSave.current = false; return; }
    if (!hasData(data)) return;                             // nunca grava vazio

    // Queda brusca de tamanho: espera confirmação do usuário
    const size = sizeOf(data);
    if (!forceSave.current && baseSize.current>2000 && size < baseSize.current*0.5) {
      setSaveBlock("queda");
      return;
    }
    forceSave.current = false;

    async function saveData() {
      const now = new Date().toISOString();
      // Cópia no aparelho (antes de tudo)
      try { localStorage.setItem(BACKUP_KEY, JSON.stringify({ at: now, data })); } catch {}

      let ok = false;
      if (lastUpdated.current) {
        // Grava SÓ se a versão no servidor ainda for a que este aparelho conhece.
        // Se outro aparelho gravou antes, nenhuma linha é alterada → conflito.
        const { data: rows, error } = await supabase
          .from("app_state")
          .update({ data, updated_at: now })
          .eq("id", "moneycheck")
          .eq("updated_at", lastUpdated.current)
          .select("id");
        if (error) { console.error("Erro ao salvar dados:", error); return; }
        if (!rows || rows.length===0) { setSaveBlock("conflito"); return; }
        ok = true;
      } else {
        // Primeira gravação (linha ainda não existe)
        const { error } = await supabase.from("app_state").upsert({ id:"moneycheck", data, updated_at: now });
        if (error) { console.error("Erro ao salvar dados:", error); return; }
        ok = true;
      }

      if (ok) {
        lastUpdated.current = now;
        baseSize.current    = size;
        setSaveBlock(null);
        // Cópia do dia no Supabase (uma linha por dia; falha aqui não atrapalha)
        supabase.from("app_state")
          .upsert({ id:`moneycheck_bkp_${now.slice(0,10)}`, data, updated_at: now })
          .then(({error})=>{ if(error) console.error("Erro no backup diário:", error); });
      }
    }
    saveData();
  }, [data, loaded]);

  const yd = data[year] || emptyYear();
  const md = yd.months[month] || emptyMonth();

  // Update a single month
  const updMonth = useCallback((m,md)=>{
    setData(prev=>{
      const yd=prev[year]?{...prev[year]}:emptyYear();
      yd.months={...yd.months,[m]:md};
      return {...prev,[year]:yd};
    });
  },[year]);

  // Update entire year (for repeat feature)
  const updYear = useCallback((newYearData)=>{
    setData(prev=>({...prev,[year]:newYearData}));
  },[year]);

  // Atualiza vários meses (inclusive de anos diferentes) numa única gravação.
  // Usado pelo cartão: dez/2026 grava os gastos e jan/2027 recebe o realizado da fatura.
  const updMonths = useCallback((updates)=>{
    setData(prev=>{
      const next={...prev};
      updates.forEach(({y,m,md})=>{
        const base=next[y]||emptyYear();               // cria o ano se ainda não existir
        next[y]={...base, months:{...base.months,[m]:md}};
      });
      return next;
    });
  },[]);

  // Grava um gasto do cartão em vários meses de uma vez.
  // Em cada mês: soma na categoria (mergeCharges) e garante a linha "Cartão de Crédito";
  // no mês da fatura (mês seguinte, virando o ano em dez): só atualiza o total (ccTotal),
  // sem mexer no realizado — que continua sendo confirmado no lápis.
  // Edita (patch) ou apaga (patch=null) todas as parcelas de um gasto agendado.
  // itens: [{m, id}] — mês e id da parcela em cada mês. Atualiza também o total da fatura (ccTotal).
  const ccSeries = useCallback((y, itens, patch)=>{
    setData(prev=>{
      let next={...prev};
      const getMd=(yy,m)=>({...emptyMonth(),...(next[yy]?.months?.[m]||{})});
      const setMd=(yy,m,md)=>{ const base=next[yy]||emptyYear(); next={...next,[yy]:{...base,months:{...base.months,[m]:md}}}; };
      itens.forEach(({m,id})=>{
        const md=getMd(y,m);
        const charges=patch ? (md.ccCharges||[]).map(c=>c.id===id?{...c,...patch}:c)
                            : (md.ccCharges||[]).filter(c=>c.id!==id);
        setMd(y,m,{...md,ccCharges:charges});
        // Total da fatura no mês seguinte (dez → jan do ano seguinte)
        const total=charges.reduce((s,c)=>s+c.value,0);
        const ny=m===11?y+1:y, nm=(m+1)%12;
        const nmd=getMd(ny,nm);
        const nd=(nmd.despesas||[]).map(e=>e.desc==="Cartão de Crédito"?{...e,ccTotal:total}:e);
        setMd(ny,nm,{...nmd,despesas:nd});
      });
      return next;
    });
  },[]);

  // targets: [{y, m, charge}] — cada mês recebe seu próprio lançamento (parcela com nº, se houver)
  const addCCCharge = useCallback((targets, charge)=>{
    setData(prev=>{
      let next={...prev};
      const getMd=(y,m)=>({...emptyMonth(),...(next[y]?.months?.[m]||{})});
      const setMd=(y,m,md)=>{ const base=next[y]||emptyYear(); next={...next,[y]:{...base,months:{...base.months,[m]:md}}}; };
      targets.forEach((t)=>{
        const {y,m}=t;
        const md=getMd(y,m);
        // Guarda o lançamento individual (o agrupamento por categoria é só na tela)
        const charges=[...(md.ccCharges||[]),{...(t.charge||charge),id:uid()}];
        const total=charges.reduce((s,c)=>s+c.value,0);
        const desp=[...(md.despesas||[])];
        if(!desp.some(e=>e.desc==="Cartão de Crédito"))
          desp.push({id:uid(),desc:"Cartão de Crédito",planned:0,actual:null,recurrent:false});
        setMd(y,m,{...md,ccCharges:charges,despesas:desp});
        const ny=m===11?y+1:y, nm=(m+1)%12;
        const nmd=getMd(ny,nm);
        const nd=[...(nmd.despesas||[])];
        const i=nd.findIndex(e=>e.desc==="Cartão de Crédito");
        if(i>=0) nd[i]={...nd[i],ccTotal:total};
        else nd.push({id:uid(),desc:"Cartão de Crédito",planned:0,actual:null,ccTotal:total,recurrent:false});
        setMd(ny,nm,{...nmd,despesas:nd});
      });
      return next;
    });
  },[]);

  // Apaga um lançamento recorrente e as cópias dele nos meses seguintes.
  // Cópias: mesmo seriesId (lançamentos novos) ou, nos antigos sem seriesId,
  // mesmo nome + marcado como recorrente no mesmo ano.
  // Cópias futuras que já foram REALIZADAS são mantidas (para não perder o histórico).
  const deleteSeries = useCallback((type, list, y0, m0)=>{
    const k=KEY[type];
    const ids=new Set(list.map(e=>e.id));
    const sids=new Set(list.map(e=>e.seriesId).filter(Boolean));
    const names=new Set(list.filter(e=>e.recurrent).map(e=>normCat(e.desc)));
    setData(prev=>{
      const next={...prev};
      Object.keys(prev).map(Number).filter(y=>Number.isFinite(y)&&y>=y0).forEach(y=>{
        const base=next[y]; if(!base?.months) return;
        const months={...base.months};
        for(let m=0;m<12;m++){
          if(y===y0 && m<m0) continue;
          const md=months[m]; if(!md||!md[k]) continue;
          const filtered=md[k].filter(e=>{
            if(y===y0 && m===m0) return !ids.has(e.id);                              // mês aberto: apaga os escolhidos
            // Com seriesId: só as cópias da mesma série; sem (dados antigos): mesmo nome recorrente no ano
            const sameSeries = sids.size ? (!!e.seriesId && sids.has(e.seriesId))
              : (y===y0 && e.recurrent && names.has(normCat(e.desc)));
            return !(sameSeries && e.actual==null);                                 // futuros pendentes saem
          });
          if(filtered.length!==md[k].length) months[m]={...md,[k]:filtered};
        }
        next[y]={...base,months};
      });
      return next;
    });
  },[]);

  // Mês em que cai a fatura do cartão: o seguinte, virando o ano em dezembro
  const nextYear     = month===11 ? year+1 : year;
  const nextMonthIdx = (month+1)%12;
  const nextMd       = (data[nextYear]||emptyYear()).months[nextMonthIdx]||emptyMonth();
  const nextLabel    = `${MONTHS[nextMonthIdx]}/${String(nextYear).slice(2)}`;

  // Saldo em Conta acumulado (cruza anos) e saldo das reservas por tipo até o mês aberto
  const {cumPlanned,cumActual} = calcCumulativeAll(data,year,month);
  const reserveAcum = reserveBalances(data,year,month);

  // Seletor de ano: chevrons azuis em volta do ano (estilo iOS)
  const YearPicker = ({size=17}) => (
    <div style={{display:"flex",alignItems:"center",gap:6}}>
      <button onClick={()=>setYear(y=>y-1)} className="btn-hover" aria-label="Ano anterior"
        style={{background:"none",border:"none",cursor:"pointer",padding:4,display:"flex"}}>
        <Ico name="left" size={20} color={C.blue} stroke={2.4}/>
      </button>
      <span className="num" style={{color:C.text,fontWeight:600,fontSize:size,minWidth:46,textAlign:"center"}}>{year}</span>
      <button onClick={()=>setYear(y=>y+1)} className="btn-hover" aria-label="Próximo ano"
        style={{background:"none",border:"none",cursor:"pointer",padding:4,display:"flex"}}>
        <Ico name="right" size={20} color={C.blue} stroke={2.4}/>
      </button>
    </div>
  );

  // Falha ao carregar: avisa e oferece tentar de novo (nada é gravado nesse estado)
  if(loadError) return(
    <div style={{display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",
      height:"100vh",background:C.bg,gap:14,fontFamily:FONT,padding:24,textAlign:"center"}}>
      <IconTile name="alert" color={C.orange} size={56}/>
      <div style={{color:C.text,fontSize:17,fontWeight:600}}>Não foi possível carregar seus dados</div>
      <div style={{color:C.textDim,fontSize:14,maxWidth:320}}>
        Seus dados não foram alterados. Verifique a internet e tente de novo.
      </div>
      <div style={{color:C.textFaint,fontSize:12,maxWidth:320}}>{loadError}</div>
      <button onClick={()=>window.location.reload()} className="btn-hover"
        style={{marginTop:6,background:C.blue,border:"none",borderRadius:12,color:"#fff",
          padding:"12px 22px",fontSize:16,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
        Tentar de novo
      </button>
    </div>
  );

  if(!loaded) return(
    <div style={{display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",
      height:"100vh",background:C.bg,gap:14,fontFamily:FONT}}>
      <div style={{animation:"pulse 1.5s infinite"}}><IconTile name="wallet" color={C.green} size={56}/></div>
      <div style={{color:C.textDim,fontSize:15}}>Carregando…</div>
    </div>
  );

  return (
    <>
      <style>{STYLES}</style>
      <div style={{minHeight:"100vh",background:C.bg,fontFamily:FONT,
        color:C.text,boxSizing:"border-box"}}>

        {/* Outro aparelho gravou depois: não sobrescreve, pede para recarregar */}
        {saveBlock==="conflito" && (
          <div style={{background:C.orange,color:"#000",padding:"12px 16px",fontSize:14,fontWeight:500,
            display:"flex",alignItems:"center",justifyContent:"space-between",gap:12,flexWrap:"wrap"}}>
            <span>Os dados foram alterados em outro aparelho. Recarregue para ver a versão mais recente (nada foi sobrescrito).</span>
            <button onClick={()=>window.location.reload()}
              style={{background:"#000",color:"#fff",border:"none",borderRadius:99,padding:"7px 14px",
                fontSize:14,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>Recarregar</button>
          </div>
        )}
        {/* Queda brusca no volume de dados: só grava se o usuário confirmar */}
        {saveBlock==="queda" && (
          <div style={{background:C.red,color:"#fff",padding:"12px 16px",fontSize:14,fontWeight:500,
            display:"flex",alignItems:"center",justifyContent:"space-between",gap:12,flexWrap:"wrap"}}>
            <span>Muitos dados sumiram de uma vez. Por segurança, nada foi salvo.</span>
            <div style={{display:"flex",gap:8}}>
              <button onClick={()=>window.location.reload()}
                style={{background:"#fff",color:"#000",border:"none",borderRadius:99,padding:"7px 14px",
                  fontSize:14,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>Recarregar</button>
              <button onClick={()=>{ forceSave.current=true; setSaveBlock(null); setData(d=>({...d})); }}
                style={{background:"transparent",color:"#fff",border:"1px solid #fff",borderRadius:99,padding:"7px 14px",
                  fontSize:14,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>Salvar assim mesmo</button>
            </div>
          </div>
        )}

        {/* Abriu sem dados, mas este aparelho tem uma cópia: oferece restaurar */}
        {!hasData(data) && hasData(readLocalBackup()?.data) && (
          <div style={{background:C.orange,color:"#000",padding:"12px 16px",fontSize:14,fontWeight:500,
            display:"flex",alignItems:"center",justifyContent:"space-between",gap:12,flexWrap:"wrap"}}>
            <span>Nenhum dado encontrado. Há uma cópia neste aparelho de {new Date(readLocalBackup().at).toLocaleString("pt-BR")}.</span>
            <button onClick={()=>setData(readLocalBackup().data)}
              style={{background:"#000",color:"#fff",border:"none",borderRadius:99,padding:"7px 14px",
                fontSize:14,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
              Restaurar
            </button>
          </div>
        )}

        {/* ── Barra superior translúcida (como a barra de navegação do iOS) ── */}
        <div style={{background:"rgba(0,0,0,0.72)",backdropFilter:"saturate(180%) blur(20px)",
          WebkitBackdropFilter:"saturate(180%) blur(20px)",borderBottom:`0.5px solid ${C.border}`,
          padding:"0 16px",position:"sticky",top:0,zIndex:200,
          display:"flex",alignItems:"center",gap:12,height:56}}>
          <div style={{display:"flex",alignItems:"center",gap:10}}>
            <IconTile name="wallet" color={C.green} size={32}/>
            <div>
              <div style={{fontWeight:700,fontSize:17,color:C.text,lineHeight:1.1}}>Fluxo</div>
              <div style={{fontSize:12,color:C.textDim}}>Caixa pessoal</div>
            </div>
          </div>
          <div style={{flex:1}}/>
          {/* Ano (computador) */}
          <div className="header-year"><YearPicker/></div>
          {/* Controle segmentado Mensal / Anual */}
          <div style={{display:"flex",background:"#767680",backgroundColor:"rgba(118,118,128,0.24)",borderRadius:9,padding:2}}>
            {[["month","Mensal"],["annual","Anual"]].map(([v,l])=>(
              <button key={v} onClick={()=>setView(v)} style={{
                background:view===v?"#636366":"transparent",border:"none",
                color:C.text,borderRadius:7,padding:"6px 14px",cursor:"pointer",
                fontFamily:"inherit",fontSize:14,fontWeight:view===v?600:400,transition:"background .2s"
              }}>{l}</button>
            ))}
          </div>
        </div>

        {/* ── Meses ── */}
        {view==="month" && (
          <div style={{borderBottom:`0.5px solid ${C.border}`,background:C.bg}}>
            {/* Ano — só no celular */}
            <div className="mobile-year-row" style={{display:"none",alignItems:"center",justifyContent:"center",padding:"8px 16px 0"}}>
              <YearPicker/>
            </div>
            {/* Meses em cápsulas roláveis; o selecionado fica destacado */}
            <div style={{display:"flex",overflowX:"auto",padding:"10px 12px 12px",gap:4,scrollbarWidth:"none"}}>
            {MONTHS.map((m,i)=>{
              const s=calcMonthForDisplay(yd.months[i]||emptyMonth(), year, i);
              const hasData=(yd.months[i]?.receitas?.length||0)+(yd.months[i]?.despesas?.length||0)+(yd.months[i]?.reservas?.length||0)>0;
              const isActive=month===i;
              const isToday=i===today.getMonth()&&year===today.getFullYear();   // mês do calendário
              return (
                <button key={i} onClick={()=>setMonth(i)} className="btn-hover" style={{
                  background:isActive?C.card:"transparent",border:"none",borderRadius:14,
                  color:isActive?C.text:C.textDim,
                  padding:"8px 12px",cursor:"pointer",fontFamily:"inherit",
                  fontSize:15,fontWeight:isActive?600:400,
                  display:"flex",flexDirection:"column",alignItems:"center",gap:2,
                  transition:"background .2s",minWidth:56,flexShrink:0,position:"relative"
                }}>
                  {/* Ponto azul no mês do calendário */}
                  {isToday&&<span style={{position:"absolute",top:6,right:8,width:5,height:5,borderRadius:3,background:C.blue}}/>}
                  {m}
                  {/* Saldo realizado do mês */}
                  <span className="num" style={{fontSize:11,fontWeight:500,minHeight:13,
                    color:!hasData?"transparent":s.actual>=0?C.green:C.red}}>
                    {hasData ? `${s.actual>=0?"+":""}${fmtK(s.actual)}` : "·"}
                  </span>
                </button>
              );
            })}
            </div>
          </div>
        )}

        {/* ── Conteúdo ── */}
        <div className="content-pad" style={{padding:"20px 16px 40px",maxWidth:1100,margin:"0 auto"}}>
          {view==="month" ? (
            <>
              {/* Título grande (Large Title do iOS) */}
              <div className="month-title-block" style={{marginBottom:18}}>
                <h2 style={{margin:0,fontSize:34,fontWeight:700,color:C.text,letterSpacing:-0.6,lineHeight:1.1}}>
                  {MONTHS_FULL[month]} <span style={{color:C.textDim,fontWeight:600}}>{year}</span>
                </h2>
                <div style={{fontSize:15,color:C.textDim,marginTop:4}}>Planejado e realizado</div>
              </div>
              <MonthPanel
                key={`${year}-${month}`}
                monthData={md} monthIdx={month} year={year}
                cumPlanned={cumPlanned} cumActual={cumActual}
                onUpdateMonth={updated=>updMonth(month,updated)}
                onUpdateYear={updYear}
                allYearData={yd}
                nextMonthData={nextMd}
                nextLabel={nextLabel}
                recentCats={recentCategories(data)}   // categorias recentes de todos os meses/anos
                reserveAcum={reserveAcum}             // saldo acumulado de cada reserva
                onAddCharge={addCCCharge}             // gasto do cartão (com ou sem repetição)
                onDeleteSeries={deleteSeries}         // apagar recorrência nos meses futuros
                onCCSeries={ccSeries}                 // editar/apagar série inteira de gasto agendado
                onSyncCC={(cur,nxt)=>updMonths([
                  {y:year,     m:month,        md:cur},   // mês atual (gastos do cartão)
                  {y:nextYear, m:nextMonthIdx, md:nxt},   // mês da fatura (realizado/previsto)
                ])}
              />
            </>
          ) : (
            <>
              <div className="month-title-block" style={{marginBottom:18,display:"flex",alignItems:"flex-end",
                justifyContent:"space-between",gap:10,flexWrap:"wrap"}}>
                <div>
                  <h2 style={{margin:0,fontSize:34,fontWeight:700,color:C.text,letterSpacing:-0.6,lineHeight:1.1}}>
                    Visão Anual <span style={{color:C.textDim,fontWeight:600}}>{year}</span>
                  </h2>
                  <div style={{fontSize:15,color:C.textDim,marginTop:4}}>Resumo e projeções</div>
                </div>
                {/* Ano — visão anual no celular */}
                <div className="mobile-annual-year" style={{display:"none"}}><YearPicker size={16}/></div>
              </div>
              <AnnualView yearData={yd} year={year} allData={data}/>
            </>
          )}
        </div>
      </div>
    </>
  );
}
