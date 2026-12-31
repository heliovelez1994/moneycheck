import { useState, useEffect, useCallback } from "react";
import {
  BarChart, Bar, AreaChart, Area,
  XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, ReferenceLine
} from "recharts";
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
const CAT_ICONS = {
  "Salário":"💼","Cartão de Crédito":"💳","13º Salário":"🎁","PLR":"🏆","Férias":"🌴","Abono":"📋",
  "Nilce":"👩‍🦰","Cláudio":"👤","Apartamento":"🏠","Diarista":"🧹","Celular":"📱","Amortização":"🏠","Viagem":"✈️","Nubank":"🟪","CDB":"🏦",
  
};

// ─── Data helpers ─────────────────────────────────────────────────────────────
const emptyMonth = () => ({ receitas: [], despesas: [], reservas: [] });
const emptyYear  = () => { const m={}; for(let i=0;i<12;i++) m[i]=emptyMonth(); return { months:m }; };
const uid  = () => Math.random().toString(36).slice(2);
const fmt  = v => new Intl.NumberFormat("pt-BR",{style:"currency",currency:"BRL",minimumFractionDigits:0,maximumFractionDigits:0}).format(v||0);
const fmtK = v => { const a=Math.abs(v); return (v<0?"-":"")+(a>=1000?`${(a/1000).toFixed(1)}k`:a.toFixed(0)); };
const catIcon = desc => CAT_ICONS[desc] || "📌";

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
        if (!map[k]) map[k] = { name:(r.desc||"").trim(), acum:0 };
        map[k].acum += r.actual!=null ? r.actual : 0;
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
  bg:"#030712", surface:"#080e1d", card:"#0c1422",
  border:"#1a2744", borderHover:"#2a4070",
  green:"#4ade80", greenDim:"#4ade8022", greenBorder:"#4ade8033",
  purple:"#a78bfa", purpleDim:"#a78bfa22",
  blue:"#60a5fa",  blueDim:"#60a5fa22",
  red:"#f87171",   redDim:"#f8717122",
  orange:"#fb923c",yellow:"#fbbf24",
  cyan:"#22d3ee",  cyanDim:"#22d3ee22",   // cor das reservas
  text:"#f8fafc",      // muito mais claro
  textMid:"#cbd5e1",   // médio claro
  textDim:"#94a3b8",   // subtítulos visíveis
  textFaint:"#64748b", // apenas detalhes
};

const inp = (extra={}) => ({
  background:C.surface, border:`1px solid ${C.border}`, borderRadius:10,
  color:C.text, padding:"11px 14px", fontSize:14, fontFamily:"inherit",
  outline:"none", transition:"border-color .2s", ...extra
});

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

const glassCard = (accent="#4ade80", extra={}) => ({
  background:`linear-gradient(145deg,${accent}14 0%,${C.card} 55%)`,
  border:`1px solid ${accent}28`, borderRadius:20,
  padding:"22px 24px", position:"relative", overflow:"hidden", ...extra
});

// ─── Global styles ────────────────────────────────────────────────────────────
const STYLES = `
  @keyframes fadeUp { from{opacity:0;transform:translateY(10px)} to{opacity:1;transform:translateY(0)} }
  @keyframes pulse  { 0%,100%{opacity:1} 50%{opacity:.4} }
  @keyframes glow   { 0%,100%{box-shadow:0 0 8px #4ade8066} 50%{box-shadow:0 0 16px #4ade80aa} }
  .fade-up  { animation: fadeUp .3s ease both; }
  .row-hover:hover { background:#0d1a2d !important; transform:translateX(3px); transition:all .15s ease; }
  .btn-hover:hover { opacity:.82; transform:scale(.96); transition:all .15s; }
  input:focus, select:focus { border-color:#60a5fa !important; box-shadow:0 0 0 3px #60a5fa1a; }
  ::-webkit-scrollbar { width:4px; height:4px; }
  ::-webkit-scrollbar-track { background:#080e1d; }
  ::-webkit-scrollbar-thumb { background:#1a2744; border-radius:99px; }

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
    .month-title-block h2 { font-size: 17px !important; }
    .content-pad   { padding: 14px 12px !important; }
    .card-value    { font-size: 26px !important; }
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
  let bg,tx,label,ico;
  if(isReceita){
    // receita: mais é melhor
    [bg,tx,label,ico] =
      v>=100 ? [C.greenDim, C.green,  "Ótimo",   "🚀"] :
      v>=50  ? ["#fbbf2422",C.yellow, "Parcial", "🔔"] :
               [C.redDim,   C.red,    "Baixo",   "⚠️"];
  } else {
    // despesa: menos é melhor
    [bg,tx,label,ico] =
      v>100 ? [C.redDim, C.red, "Excedido","🚨"] :
              [C.greenDim, C.green, "OK", "✅"];
  }
  return (
    <span style={{display:"inline-flex",alignItems:"center",gap:5,background:bg,color:tx,
      border:`1px solid ${tx}44`,borderRadius:99,padding:"4px 11px",
      fontSize:12,fontWeight:700,whiteSpace:"nowrap",letterSpacing:0.3}}>
      <span>{ico}</span>{label} · {v.toFixed(0)}%
    </span>
  );
}

// ─── Progress bar ─────────────────────────────────────────────────────────────
function ProgressBar({ actual, planned, label, ico, isReceita=false }) {
  if (!planned) return null;
  const pct = Math.min((actual/planned)*100,100);
  const rawPct = (actual/planned)*100;
  let color;
  if(isReceita){
    color = rawPct>=100?C.green:rawPct>=50?C.yellow:C.red;
  } else {
    color = rawPct>100?C.red:rawPct>=90?C.orange:rawPct>=75?C.yellow:C.green;
  }
  return (
    <div style={{marginBottom:16}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:7}}>
        <span style={{color:C.textMid,fontSize:14,display:"flex",alignItems:"center",gap:7,fontWeight:600}}>
          {ico && <span style={{fontSize:16}}>{ico}</span>}{label}
        </span>
        <span style={{fontSize:14,fontWeight:800,color}}>
          {fmt(actual)}
          <span style={{color:C.textDim,fontWeight:500,fontSize:13}}> / {fmt(planned)}</span>
        </span>
      </div>
      <div style={{background:"#050a12",borderRadius:99,height:8,overflow:"hidden"}}>
        <div style={{width:`${pct}%`,
          background:`linear-gradient(90deg,${color}77,${color})`,
          height:"100%",borderRadius:99,
          transition:"width .65s cubic-bezier(.4,0,.2,1)",
          boxShadow:`0 0 10px ${color}55`}}/>
      </div>
      <div style={{display:"flex",justifyContent:"space-between",marginTop:4}}>
        <span style={{fontSize:11,color:C.textFaint}}>{isReceita?"Realizado":"Gasto"}</span>
        <span style={{fontSize:12,color,fontWeight:700}}>{rawPct.toFixed(0)}%</span>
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

  // Aporte realizado no mês por tipo de reserva
  const mesPorTipo = {};
  monthReservas.forEach(r=>{
    const k = normCat(r.desc);
    mesPorTipo[k] = (mesPorTipo[k]||0) + (r.actual!=null ? r.actual : 0);
  });
  // Reservas com saldo acumulado ou aporte no mês, da maior para a menor
  const reservas = Object.entries(reserveAcum||{})
    .map(([k,r])=>({ ...r, mes: mesPorTipo[k]||0 }))
    .filter(r=>Math.round(r.acum)!==0 || r.mes!==0)
    .sort((a,b)=>b.acum-a.acum);
  const totalRes = reservas.reduce((s,r)=>s+r.acum,0);

  // caption: rótulo pequeno acima do valor principal
  // dv: diferença para o pill "acima/abaixo do plano" (omitido = sem pill)
  // children: conteúdo extra no fim do card
  const Card = ({ title, ico, caption, mainVal, subLabel, subVal, dv, accent, children }) => (
    <div style={glassCard(accent,{flex:1,minWidth:0})}>
      <div style={{position:"absolute",top:-50,right:-50,width:160,height:160,borderRadius:"50%",
        background:`radial-gradient(circle,${accent}1a,transparent 70%)`,pointerEvents:"none"}}/>
      <div style={{position:"absolute",bottom:-30,left:-30,width:100,height:100,borderRadius:"50%",
        background:`radial-gradient(circle,${accent}0d,transparent 70%)`,pointerEvents:"none"}}/>

      {/* Título */}
      <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:16}}>
        <div style={{width:36,height:36,borderRadius:11,background:`${accent}25`,
          display:"flex",alignItems:"center",justifyContent:"center",fontSize:18,
          boxShadow:`0 2px 8px ${accent}33`}}>{ico}</div>
        <span style={{fontSize:12,color:accent,fontWeight:800,letterSpacing:1,textTransform:"uppercase"}}>{title}</span>
      </div>

      {/* Valor principal (com rótulo opcional acima) */}
      {caption && (
        <div style={{fontSize:11,color:C.textDim,fontWeight:700,letterSpacing:0.8,marginBottom:6}}>{caption}</div>
      )}
      <div className="card-value" style={{fontSize:36,fontWeight:900,lineHeight:1,marginBottom:10,
        color:mainVal>=0?accent:C.red,
        textShadow:`0 0 24px ${mainVal>=0?accent:C.red}55`}}>
        {fmt(mainVal)}
      </div>

      {/* Linha secundária */}
      <div style={{fontSize:15,color:C.textMid,marginBottom:dv!=null||children?14:0,fontWeight:600}}>
        {subLabel}:{" "}
        <span style={{color:C.textDim,fontWeight:800}}>{fmt(subVal)}</span>
      </div>

      {children}

      {/* Pill de desvio vs plano */}
      {dv!=null && (
        <div className="balance-pill" style={{display:"inline-flex",alignItems:"center",gap:7,marginTop:children?14:0,
          background:`${dv>=0?accent:C.red}18`,border:`1px solid ${dv>=0?accent:C.red}38`,
          borderRadius:11,padding:"8px 16px",fontSize:14,fontWeight:800,color:dv>=0?accent:C.red}}>
          <span style={{fontSize:16}}>{dv>=0?"📈":"📉"}</span>
          {fmt(Math.abs(dv))} {dv>=0?"acima":"abaixo"} do plano
        </div>
      )}
    </div>
  );

  return (
    <div className="fade-up hero-grid" style={{display:"flex",gap:16,marginBottom:22,flexWrap:"wrap"}}>
      {/* 1º: Saldo em Conta */}
      <Card title="Saldo em Conta" ico="🏦" accent={C.purple}
        mainVal={cumActual} subLabel="Planejado acum." subVal={cumPlanned}>
        {/* Botão "Ver reservas" (mesmo estilo do "Ver gastos" do cartão) */}
        <button onClick={()=>setShowRes(s=>!s)} className="btn-hover"
          style={{background:C.blueDim,border:`1px solid ${C.blue}44`,borderRadius:9,
          color:C.blue,padding:"7px 13px",cursor:"pointer",fontSize:13,fontWeight:800,
          display:"inline-flex",alignItems:"center",gap:5}}>
          {showRes?"▲ Recolher":"▼ Ver reservas"}
        </button>

        {/* Reservas realizadas no mês e acumuladas até o mês, por tipo */}
        {showRes && (
          <div style={{marginTop:12,background:"#050a12",borderRadius:10,border:`1px solid ${C.border}`,overflow:"hidden"}}>
            {reservas.length===0 ? (
              <div style={{padding:"14px",fontSize:13,color:C.textFaint,fontStyle:"italic"}}>Nenhuma reserva realizada</div>
            ) : (<>
              <div style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) auto auto",gap:10,padding:"8px 12px",
                borderBottom:`1px solid ${C.border}`,fontSize:11,color:C.textDim,fontWeight:700,letterSpacing:0.6}}>
                <span>TIPO</span><span style={{textAlign:"right"}}>NO MÊS</span><span style={{textAlign:"right"}}>ACUMULADO</span>
              </div>
              {reservas.map(r=>(
                <div key={r.name} style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) auto auto",gap:10,
                  padding:"9px 12px",borderBottom:`1px solid ${C.border}18`,fontSize:13,alignItems:"center"}}>
                  <span style={{color:C.textMid,fontWeight:600,wordBreak:"break-word"}}>{catIcon(r.name)} {r.name}</span>
                  <span style={{textAlign:"right",color:r.mes?C.cyan:C.textFaint,fontWeight:700,whiteSpace:"nowrap"}}>
                    {r.mes ? `+${fmt(r.mes)}` : "—"}
                  </span>
                  <span style={{textAlign:"right",color:C.text,fontWeight:800,whiteSpace:"nowrap"}}>{fmt(r.acum)}</span>
                </div>
              ))}
              <div style={{display:"flex",justifyContent:"space-between",padding:"9px 12px",background:`${C.cyan}0a`}}>
                <span style={{fontSize:12,color:C.textDim,fontWeight:700}}>TOTAL RESERVAS</span>
                <span style={{fontSize:14,color:C.cyan,fontWeight:900}}>{fmt(totalRes)}</span>
              </div>
            </>)}
          </div>
        )}
      </Card>

      {/* 2º: Mês — saldo realizado do mês em destaque; embaixo o planejado do mês */}
      <Card title={`Saldo · ${monthLabel}`} ico="📅" accent={C.blue}
        caption="SALDO DO MÊS" mainVal={actual}
        subLabel="Planejado mês" subVal={planned}/>
    </div>
  );
}
// ─── Entry Row ────────────────────────────────────────────────────────────────
function EntryRow({ entry, type, onUpdate, onDelete }) {
  const [editing,setEditing] = useState(false);
  const [ld,setLd] = useState(entry.desc);
  const [lp,setLp] = useState(entry.planned||"");
  const [la,setLa] = useState(entry.actual!=null?entry.actual:"");

  const save = () => {
    const plannedVal = parseFloat(lp)||0;
    const actualVal  = la!==""?parseFloat(la):plannedVal;
    onUpdate(entry.id,{desc:ld,planned:plannedVal,actual:actualVal});
    setEditing(false);
  };

  // Abre a edição com os valores atuais. Na linha "Cartão de Crédito" ainda não
  // confirmada, o Realizado já vem preenchido com o total da fatura (ccTotal).
  const openEdit = () => {
    setLd(entry.desc);
    setLp(entry.planned||"");
    setLa(entry.actual!=null ? entry.actual : (entry.ccTotal!=null ? entry.ccTotal : ""));
    setEditing(true);
  };
  // Total da fatura diferente do confirmado (ou ainda não confirmado) → mostra aviso
  const faturaPendente = entry.ccTotal!=null && entry.ccTotal!==entry.actual;

  const isRec  = type==="receita";
  const col    = isRec?C.green:C.red;
  const actVal = entry.actual!=null?entry.actual:entry.planned;
  const diff   = entry.actual!=null?entry.actual-entry.planned:0;

  if(editing) return (
    <tr style={{background:"#091220",borderBottom:`1px solid ${C.border}`}}>
      <td colSpan={4} style={{padding:"10px 12px"}}>
        <div className="entry-editing-row" style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"center"}}>
          {/* Descrição — linha inteira no mobile, flex normal no desktop */}
          <div className="edit-desc" style={{display:"flex",alignItems:"center",gap:8,flex:"1 1 160px",minWidth:120}}>
            <span style={{fontSize:20,flexShrink:0}}>{catIcon(ld)}</span>
            <input list={`ec-${type}-${entry.id}`} value={ld} onChange={e=>setLd(e.target.value)}
              style={inp({flex:1,minWidth:0})}/>
            <datalist id={`ec-${type}-${entry.id}`}>
              {CATS[isRec?"receita":"despesa"].map(c=><option key={c} value={c}/>)}
            </datalist>
          </div>
          {/* Planejado */}
          <input type="number" value={lp} onChange={e=>setLp(e.target.value)}
            style={inp({flex:"1 1 90px",minWidth:80,maxWidth:140})} placeholder="Planejado"/>
          {/* Realizado */}
          <input type="number" value={la} onChange={e=>setLa(e.target.value)}
            style={inp({flex:"1 1 90px",minWidth:80,maxWidth:140})} placeholder="Realizado"/>
          {/* Botões */}
          <div className="edit-btns" style={{display:"flex",gap:6,flexShrink:0}}>
            <button onClick={save} className="btn-hover"
              style={{background:C.greenDim,border:`1px solid ${C.green}55`,borderRadius:9,
              color:C.green,padding:"7px 14px",cursor:"pointer",fontFamily:"inherit",fontSize:13,fontWeight:800}}>
              ✓
            </button>
            <button onClick={()=>setEditing(false)} className="btn-hover"
              style={{background:"#1e293b",border:`1px solid ${C.border}`,borderRadius:9,
              color:C.textMid,padding:"7px 12px",cursor:"pointer",fontFamily:"inherit",fontSize:13}}>✕</button>
          </div>
        </div>
      </td>
    </tr>
  );

  return (
    <tr className="row-hover" style={{borderBottom:`1px solid ${C.border}18`}}>
      <td style={{padding:"12px 12px"}}>
        <div style={{display:"flex",alignItems:"center",gap:10}}>
          <div style={{width:34,height:34,borderRadius:10,background:`${col}18`,
            display:"flex",alignItems:"center",justifyContent:"center",fontSize:18,flexShrink:0}}>
            {catIcon(entry.desc)}
          </div>
          <div>
            <div style={{color:C.text,fontSize:14,fontWeight:600}}>{entry.desc}</div>
            {/* Cartão: total da fatura aguardando confirmação no ✎ */}
            {faturaPendente && (
              <div style={{fontSize:11,color:C.yellow,fontWeight:700}}>💳 fatura {fmt(entry.ccTotal)} · confirmar no ✎</div>
            )}
            {entry.recurrent && (
              <div style={{fontSize:11,color:C.purple,fontWeight:700,display:"flex",alignItems:"center",gap:3}}>
                🔁 Recorrente
              </div>
            )}
          </div>
        </div>
      </td>
      <td className="col-planejado" style={{padding:"12px 12px",color:C.textDim,fontSize:14,fontWeight:800}}>{fmt(entry.planned)}</td>
      <td className="entry-val-col" style={{padding:"10px 12px",fontSize:14}}>
        <div style={{display:"flex",flexDirection:"column",gap:3}}>
          {entry.actual!=null
            ? <div style={{display:"flex",flexDirection:"column",gap:2}}>
                <span style={{color:isRec?C.green:C.red,fontWeight:800}}>{fmt(entry.actual)}</span>
                {diff!==0 && (
                  <span style={{fontSize:11,fontWeight:700,
                    color:isRec?(diff>0?C.green:C.red):(diff>0?C.red:C.green),
                    display:"flex",alignItems:"center",gap:3}}>
                    {isRec?(diff>0?"▲":"▼"):(diff>0?"▲":"▼")} {fmt(Math.abs(diff))}
                  </span>
                )}
              </div>
            : <span style={{color:C.textFaint,fontStyle:"italic",fontSize:13,display:"flex",alignItems:"center",gap:4}}>
                🔄
              </span>}
          {/* Planejado — só mobile */}
          {entry.planned>0 && (
            <span className="mobile-plan" style={{display:"none",fontSize:11,color:C.textDim,fontWeight:600,gap:3,alignItems:"center"}}>
              plan. {fmt(entry.planned)}
            </span>
          )}
          {/* Botões — só mobile */}
          <div className="mobile-btns" style={{display:"none",gap:5,alignItems:"center",marginTop:1}}>
            <button onClick={openEdit} className="btn-hover"
              style={{background:C.blueDim,border:`1px solid ${C.blue}44`,borderRadius:7,
              color:C.blue,padding:"4px 10px",cursor:"pointer",fontSize:12,fontWeight:700}}>✎</button>
            <button onClick={()=>onDelete(entry.id)} className="btn-hover"
              style={{background:C.redDim,border:`1px solid ${C.red}44`,borderRadius:7,
              color:C.red,padding:"4px 10px",cursor:"pointer",fontSize:12,fontWeight:700}}>✕</button>
          </div>
        </div>
      </td>
      <td className="col-status" style={{padding:"12px 12px"}}>
        <div style={{display:"flex",gap:6,alignItems:"center",flexWrap:"wrap"}}>
          {!isRec && entry.planned>0 && <StatusPill actual={actVal} planned={entry.planned} isReceita={false}/>}
          {isRec  && entry.planned>0 && <StatusPill actual={actVal} planned={entry.planned} isReceita={true}/>}
          <button onClick={openEdit} className="btn-hover"
            style={{background:C.blueDim,border:`1px solid ${C.blue}44`,borderRadius:8,
            color:C.blue,padding:"5px 11px",cursor:"pointer",fontSize:13,fontWeight:700}}>✎</button>
          <button onClick={()=>onDelete(entry.id)} className="btn-hover"
            style={{background:C.redDim,border:`1px solid ${C.red}44`,borderRadius:8,
            color:C.red,padding:"5px 11px",cursor:"pointer",fontSize:13,fontWeight:700}}>✕</button>
        </div>
      </td>
    </tr>
  );
}

// ─── Credit Card Widget ───────────────────────────────────────────────────────
// nextMonthData: dados do mês em que a fatura cai (em dezembro, é janeiro do ano seguinte)
// nextLabel:     rótulo desse mês, ex. "Jan/27"
// onSyncCC:      grava o mês atual e o mês da fatura de uma vez (mesmo se forem anos diferentes)
// recentCats:    categorias usadas recentemente (todos os meses), para a lista de sugestões
function CreditCardWidget({ monthData, nextMonthData, nextLabel, onSyncCC, recentCats=[] }) {
  const [newCharge,setNewCharge] = useState("");
  const [newCat,setNewCat]       = useState("");
  const [showSug,setShowSug]     = useState(false); // lista de categorias aberta?
  const [editPlan,setEditPlan]   = useState(false);
  const [planInput,setPlanInput] = useState("");
  const [collapsed,setCollapsed] = useState(true);

  // Gastos já agrupados por categoria (uma linha por tag)
  const charges    = mergeCharges(monthData.ccCharges);
  const totalCharges = charges.reduce((s,c)=>s+c.value,0);

  // planned do mês SEGUINTE (onde a fatura vai cair) — pode ser jan do ano seguinte
  const nextCCEntry    = nextMonthData?.despesas?.find(e=>e.desc==="Cartão de Crédito");
  const plannedNext    = nextCCEntry?.planned||0;

  // Para barra de progresso e "RESTA", usa o planejado do mês seguinte
  const planned    = plannedNext;
  const pctRaw     = planned>0?(totalCharges/planned)*100:0;
  const pct        = Math.min(pctRaw,100);
  const barColor   = pctRaw>100?C.red:pctRaw>=90?C.orange:pctRaw>=75?C.yellow:C.green;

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
    // Adiciona o novo gasto e reagrupa: se a tag já existe no mês, soma na mesma linha
    const newCharges=mergeCharges([...charges,{id:uid(),value:v,date:new Date().toLocaleDateString("pt-BR"),category:cat}]);
    syncDespesas(newCharges,null);
    setNewCharge(""); setNewCat("");
  };

  const removeCharge = (cid) => {
    const newCharges=charges.filter(c=>c.id!==cid);
    syncDespesas(newCharges,null);
  };

  const savePlan = () => {
    const v=parseFloat(planInput)||0;
    syncDespesas(charges, v); // v vai para o planned do mês seguinte
    setEditPlan(false);
  };

  // Sugestões: categorias recentes, filtradas pelo que já foi digitado
  const typed    = normCat(newCat||"");
  const sugCats  = recentCats.filter(c => !newCat.trim() || (normCat(c).includes(typed) && normCat(c)!==typed));

  return (
    <div style={{background:`linear-gradient(145deg,#1e3a5f1a,${C.card})`,
      border:`1px solid #3b82f644`,borderRadius:16,padding:"18px 20px",marginBottom:18}}>

      {/* Header row */}
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",
        marginBottom:collapsed?0:14,flexWrap:"wrap",gap:10}}>
        <div style={{display:"flex",alignItems:"center",gap:10}}>
          <div style={{width:38,height:38,borderRadius:11,
            background:"linear-gradient(135deg,#3b82f633,#1e3a5f66)",
            border:"1px solid #3b82f644",
            display:"flex",alignItems:"center",justifyContent:"center",fontSize:20}}>💳</div>
          <div>
            <div style={{fontSize:15,color:C.text,fontWeight:800}}>Cartão de Crédito</div>
            <div style={{fontSize:12,color:C.textDim}}>
              {charges.length} gasto{charges.length!==1?"s":""} · <span style={{color:C.red,fontWeight:700}}>{fmt(totalCharges)}</span>
            </div>
          </div>
        </div>
        <div style={{display:"flex",gap:14,alignItems:"center",flexWrap:"wrap"}}>
          {/* Planned value — mostra o previsto do MÊS SEGUINTE (quando a fatura cai) */}
          <div>
            <div style={{fontSize:11,color:C.textDim,fontWeight:600,marginBottom:2}}>
              PREVISTO NO MÊS SEGUINTE {nextLabel && <span style={{color:C.textFaint}}>· {nextLabel.toUpperCase()}</span>}
            </div>
            {editPlan?(
              <div style={{display:"flex",gap:6,alignItems:"center"}}>
                <input type="number" value={planInput} onChange={e=>setPlanInput(e.target.value)}
                  autoFocus onKeyDown={e=>{if(e.key==="Enter")savePlan();if(e.key==="Escape")setEditPlan(false);}}
                  style={inp({width:130,padding:"6px 10px",fontSize:13})} placeholder="R$ 0"/>
                <button onClick={savePlan} className="btn-hover"
                  style={{background:C.greenDim,border:`1px solid ${C.green}44`,borderRadius:7,
                  color:C.green,padding:"6px 10px",cursor:"pointer",fontSize:13,fontWeight:800}}>✓</button>
              </div>
            ):(
              <div style={{display:"flex",alignItems:"center",gap:6,cursor:"pointer"}}
                onClick={()=>{setPlanInput(plannedNext||"");setEditPlan(true);}}>
                <span style={{fontSize:18,fontWeight:900,color:C.textDim}}>
                  {plannedNext?fmt(plannedNext):"Definir →"}
                </span>
                <span style={{fontSize:11,color:C.textFaint}}>✎</span>
              </div>
            )}
          </div>
          {/* Resta */}
          <div style={{textAlign:"right"}}>
            <div style={{fontSize:11,color:C.textDim,fontWeight:600,marginBottom:2}}>RESTA</div>
            {(() => {
              const resta = planned - totalCharges;
              const restaColor = resta >= 0 ? C.green : C.red;
              return (
                <div style={{fontSize:22,fontWeight:900,color:restaColor}}>
                  {resta >= 0 ? "" : "-"}{fmt(Math.abs(resta))}
                </div>
              );
            })()}
          </div>
          {/* Toggle collapse */}
          <button onClick={()=>setCollapsed(c=>!c)} className="btn-hover"
            style={{background:C.blueDim,border:`1px solid ${C.blue}44`,borderRadius:9,
            color:C.blue,padding:"7px 13px",cursor:"pointer",fontSize:13,fontWeight:800,
            display:"flex",alignItems:"center",gap:5}}>
            {collapsed?"▼ Ver gastos":"▲ Recolher"}
          </button>
        </div>
      </div>

      {!collapsed && (<>
        {/* Progress */}
        {planned>0&&(
          <div style={{marginBottom:14}}>
            <div style={{background:"#050a12",borderRadius:99,height:8,overflow:"hidden",marginBottom:5}}>
              <div style={{width:`${pct}%`,
                background:`linear-gradient(90deg,${barColor}77,${barColor})`,
                height:"100%",borderRadius:99,transition:"width .5s ease",
                boxShadow:`0 0 10px ${barColor}55`}}/>
            </div>
            <div style={{display:"flex",justifyContent:"space-between",fontSize:12}}>
              <span style={{color:C.textDim}}>{charges.length} gasto{charges.length!==1?"s":""} registrado{charges.length!==1?"s":""}</span>
              <span style={{color:barColor,fontWeight:700}}>{pctRaw.toFixed(0)}% do previsto</span>
            </div>
          </div>
        )}

        {/* Quick-add */}
        <div className="cc-quick-add" style={{display:"flex",gap:8,alignItems:"stretch",flexWrap:"wrap",marginBottom:12}}>
          {/* 1º campo (esquerda): Categoria, com lista de recentes ao tocar */}
          <div className="cc-field-cat" style={{position:"relative",display:"flex",alignItems:"center",gap:6,flex:"1 1 100px",minWidth:0,
            background:C.surface,border:`1px solid #3b82f655`,borderRadius:9,padding:"0 10px"}}>
            <span style={{fontSize:13,color:C.textDim,flexShrink:0}}>🏷️</span>
            <input value={newCat} onChange={e=>{setNewCat(e.target.value);setShowSug(true);}}
              placeholder="Categoria" autoComplete="off"
              onFocus={()=>setShowSug(true)}
              // Fecha com pequeno atraso para o toque na sugestão ser registrado antes
              onBlur={()=>setTimeout(()=>setShowSug(false),200)}
              style={{background:"transparent",border:"none",outline:"none",color:C.text,
                fontSize:13,fontFamily:"inherit",padding:"9px 0",flex:1,minWidth:0}}
              onKeyDown={e=>{if(e.key==="Enter"){setShowSug(false);addCharge();} if(e.key==="Escape")setShowSug(false);}}/>

            {/* Lista suspensa com as últimas categorias usadas */}
            {showSug && sugCats.length>0 && (
              <div style={{position:"absolute",top:"calc(100% + 4px)",left:0,right:0,zIndex:50,
                background:C.card,border:`1px solid ${C.blue}55`,borderRadius:10,
                boxShadow:"0 8px 24px #000a",maxHeight:240,overflowY:"auto"}}>
                <div style={{padding:"7px 12px",fontSize:10,color:C.textFaint,fontWeight:700,letterSpacing:0.8,
                  borderBottom:`1px solid ${C.border}`}}>RECENTES</div>
                {sugCats.map(c=>(
                  <div key={c}
                    onClick={()=>{setNewCat(c);setShowSug(false);}} // preenche o campo com a categoria
                    className="row-hover"
                    style={{padding:"10px 12px",fontSize:13,color:C.textMid,fontWeight:600,cursor:"pointer",
                      borderBottom:`1px solid ${C.border}22`}}>
                    🏷️ {c}
                  </div>
                ))}
              </div>
            )}
          </div>
          {/* 2º campo (direita): Valor */}
          <div className="cc-field-val" style={{display:"flex",alignItems:"center",gap:6,flex:"0 0 110px",
            background:C.surface,border:`1px solid #3b82f655`,borderRadius:9,padding:"0 10px"}}>
            <span style={{fontSize:13,color:C.textDim,fontWeight:700,flexShrink:0}}>R$</span>
            <input type="number" inputMode="decimal" value={newCharge} onChange={e=>setNewCharge(e.target.value)}
              placeholder="Valor"
              style={{background:"transparent",border:"none",outline:"none",color:C.text,
                fontSize:13,fontFamily:"inherit",padding:"9px 0",flex:1,fontWeight:600,minWidth:0}}
              onKeyDown={e=>e.key==="Enter"&&addCharge()}/>
          </div>
          <button onClick={addCharge} className="btn-hover cc-add-btn"
            style={{background:"#3b82f622",border:"1px solid #3b82f655",borderRadius:9,
            color:C.blue,padding:"0 14px",cursor:"pointer",fontFamily:"inherit",
            fontSize:13,fontWeight:800,display:"flex",alignItems:"center",gap:5,
            whiteSpace:"nowrap",flexShrink:0}}>
            <span style={{fontSize:15}}>＋</span> Add
          </button>
        </div>

        {/* Charges list */}
        {charges.length>0&&(
          <div style={{background:"#050a12",borderRadius:10,overflow:"hidden",border:`1px solid ${C.border}`}}>
            {/* Cabeçalho: a data saiu da coluna própria e foi para baixo da tag,
                liberando largura para o nome da categoria no celular */}
            <div style={{padding:"8px 14px",borderBottom:`1px solid ${C.border}`,
              display:"grid",gridTemplateColumns:"minmax(0,1fr) auto 32px",
              fontSize:11,color:C.textDim,fontWeight:700,letterSpacing:0.6,gap:10}}>
              <span>CATEGORIA</span><span style={{textAlign:"right"}}>VALOR</span><span/>
            </div>
            {/* Linhas ordenadas do maior para o menor valor */}
            {[...charges].sort((a,b)=>b.value-a.value).map((c,i,arr)=>(
              <div key={c.id} className="row-hover"
                style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) auto 32px",alignItems:"center",gap:10,
                padding:"10px 14px",borderBottom:i<arr.length-1?`1px solid ${C.border}18`:"none"}}>
                <div style={{minWidth:0}}>
                  {/* Tag sem corte: quebra linha se o nome for longo */}
                  <span style={{fontSize:13,color:C.textMid,fontWeight:700,
                    background:`${C.blue}12`,border:`1px solid ${C.blue}22`,
                    borderRadius:6,padding:"3px 8px",display:"inline-block",maxWidth:"100%",
                    whiteSpace:"normal",wordBreak:"break-word",lineHeight:1.35}}>
                    🏷️ {c.category||"Sem categoria"}
                  </span>
                  {/* Data do último lançamento e quantos foram somados nessa tag */}
                  <div style={{fontSize:11,color:C.textFaint,marginTop:4}}>
                    {c.count>1 ? `${c.count} lançamentos · últ. ${c.date}` : c.date}
                  </div>
                </div>
                <div style={{textAlign:"right",fontSize:15,fontWeight:800,color:C.red,whiteSpace:"nowrap"}}>{fmt(c.value)}</div>
                <button onClick={()=>removeCharge(c.id)} className="btn-hover"
                  style={{background:C.redDim,border:`1px solid ${C.red}33`,borderRadius:7,
                  color:C.red,padding:"4px 8px",cursor:"pointer",fontSize:12,fontWeight:700,
                  justifySelf:"end"}}>✕</button>
              </div>
            ))}
            <div style={{padding:"10px 14px",background:`${C.red}0a`,borderTop:`1px solid ${C.border}`,
              display:"flex",justifyContent:"space-between",alignItems:"center"}}>
              <span style={{fontSize:12,color:C.textDim,fontWeight:700}}>TOTAL CARTÃO</span>
              <span style={{fontSize:17,fontWeight:900,color:C.red}}>{fmt(totalCharges)}</span>
            </div>
          </div>
        )}
      </>)}
    </div>
  );
}

// ─── Botão expandir/recolher ──────────────────────────────────────────────────
// Mesmo visual do "▼ Ver gastos" do Cartão de Crédito
function ToggleBtn({ open, onClick, label }) {
  return (
    <button onClick={onClick} className="btn-hover"
      style={{background:C.blueDim,border:`1px solid ${C.blue}44`,borderRadius:9,
      color:C.blue,padding:"7px 13px",cursor:"pointer",fontSize:13,fontWeight:800,
      display:"inline-flex",alignItems:"center",gap:5}}>
      {open?"▲ Recolher":`▼ ${label}`}
    </button>
  );
}

// ─── Reserva Row ──────────────────────────────────────────────────────────────
// Mesmo formato das linhas de Receitas/Despesas: à esquerda ícone + nome
// (e o acumulado do tipo); à direita realizado em destaque, "plan." em cinza
// menor e os botões embaixo.
// row = { name, acum, entries:[lançamentos deste mês desse tipo] }
function ReservaRow({ row, onUpdate, onDelete, last }) {
  const [editing,setEditing] = useState(false);
  const [lp,setLp] = useState("");
  const [la,setLa] = useState("");
  const e = row.entries[0];                                          // lançamento do mês (se houver)
  const has     = row.entries.length>0;
  const mesAct  = row.entries.reduce((s,x)=>s+(x.actual!=null?x.actual:0),0);
  const mesPlan = row.entries.reduce((s,x)=>s+(x.planned||0),0);
  const pendente = has && row.entries.every(x=>x.actual==null);    // só planejado
  const diff     = has && !pendente ? mesAct-mesPlan : 0;           // realizado vs planejado

  const save = () => {
    const p = parseFloat(lp)||0;
    const a = la!=="" ? parseFloat(la) : p;   // sem realizado informado → assume o planejado
    onUpdate(e.id, {planned:p, actual:a});
    setEditing(false);
  };

  // Estilo dos botões pequenos (igual aos das despesas no celular)
  const btn = (bg,col) => ({background:bg,border:`1px solid ${col}44`,borderRadius:7,color:col,
    padding:"4px 10px",cursor:"pointer",fontSize:12,fontWeight:700});

  // Modo edição: planejado e realizado do aporte deste mês
  if (editing) return (
    <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"center",padding:"10px 12px",
      background:"#091220",borderBottom:last?"none":`1px solid ${C.border}`}}>
      <span style={{fontSize:13,color:C.text,fontWeight:700,flex:"1 1 100%"}}>{catIcon(row.name)} {row.name}</span>
      <input type="number" inputMode="decimal" value={lp} onChange={x=>setLp(x.target.value)}
        placeholder="Planejado" style={inp({flex:"1 1 90px",minWidth:80,padding:"8px 10px",fontSize:13})}/>
      <input type="number" inputMode="decimal" value={la} onChange={x=>setLa(x.target.value)}
        placeholder="Realizado" style={inp({flex:"1 1 90px",minWidth:80,padding:"8px 10px",fontSize:13})}/>
      <button onClick={save} className="btn-hover" style={{...btn(C.greenDim,C.green),padding:"7px 14px",fontSize:13}}>✓</button>
      <button onClick={()=>setEditing(false)} className="btn-hover" style={{...btn("#1e293b",C.textMid),padding:"7px 12px",fontSize:13}}>✕</button>
    </div>
  );

  return (
    <div className="row-hover" style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(120px,40%)",
      alignItems:"center",gap:10,padding:"12px 12px",borderBottom:last?"none":`1px solid ${C.border}18`}}>
      {/* Esquerda: ícone + nome + acumulado do tipo */}
      <div style={{display:"flex",alignItems:"center",gap:10,minWidth:0}}>
        <div style={{width:34,height:34,borderRadius:10,background:C.cyanDim,flexShrink:0,
          display:"flex",alignItems:"center",justifyContent:"center",fontSize:18}}>{catIcon(row.name)}</div>
        <div style={{minWidth:0}}>
          <div style={{color:C.text,fontSize:14,fontWeight:600,wordBreak:"break-word"}}>{row.name}</div>
          <div style={{fontSize:11,color:C.cyan,fontWeight:700}}>acum. {fmt(row.acum)}</div>
        </div>
      </div>

      {/* Direita: realizado em destaque, plan. em cinza menor, botões */}
      <div style={{display:"flex",flexDirection:"column",gap:3,paddingLeft:6}}>
        {!has ? (
          <span style={{color:C.textFaint,fontSize:13}}>—</span>                 // sem aporte neste mês
        ) : pendente ? (
          <span style={{color:C.textFaint,fontSize:13}}>🔄</span>               // planejado, ainda não realizado
        ) : (
          <div style={{display:"flex",flexDirection:"column",gap:2}}>
            <span style={{color:C.cyan,fontWeight:800,fontSize:14}}>{fmt(mesAct)}</span>
            {/* Diferença vs plano: aplicar mais é bom (verde), menos é ruim (vermelho) */}
            {diff!==0 && (
              <span style={{fontSize:11,fontWeight:700,color:diff>0?C.green:C.red}}>
                {diff>0?"▲":"▼"} {fmt(Math.abs(diff))}
              </span>
            )}
          </div>
        )}
        {has && mesPlan>0 && (
          <span style={{fontSize:11,color:C.textDim,fontWeight:600}}>plan. {fmt(mesPlan)}</span>
        )}
        {has && (
          <div style={{display:"flex",gap:5,alignItems:"center",marginTop:1,flexWrap:"wrap"}}>
            {/* ✓ Realizar: confirma o planejado como aplicado (passa a acumular) */}
            {pendente && (
              <button title="Realizar" className="btn-hover" style={btn(C.greenDim,C.green)}
                onClick={()=>onUpdate(row.entries.map(x=>x.id), x=>({actual:x.planned||0}))}>✓</button>
            )}
            {row.entries.length===1 && (
              <button className="btn-hover" style={btn(C.blueDim,C.blue)}
                onClick={()=>{setLp(e.planned??"");setLa(e.actual??"");setEditing(true);}}>✎</button>
            )}
            <button className="btn-hover" style={btn(C.redDim,C.red)}
              onClick={()=>onDelete(row.entries.map(x=>x.id))}>✕</button>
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

  const totalMes  = entries.reduce((s,e)=>s+(e.actual!=null?e.actual:0),0);
  const totalPlan = entries.reduce((s,e)=>s+(e.planned||0),0);
  const grid = "minmax(0,1fr) minmax(120px,40%)";

  return (
    <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,overflow:"hidden",marginBottom:14}}>
      {/* Cabeçalho: realizado do mês em destaque, planejado embaixo (igual Receitas/Despesas) */}
      <div style={{background:`${C.cyan}0d`,padding:"14px 16px",borderBottom:open?`1px solid ${C.border}`:"none"}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <div style={{display:"flex",alignItems:"center",gap:8}}>
            <span style={{fontSize:20}}>🏦</span>
            <span style={{color:C.cyan,fontSize:13,fontWeight:900,letterSpacing:0.5}}>RESERVAS</span>
          </div>
          <div style={{textAlign:"right"}}>
            <div style={{color:C.cyan,fontSize:16,fontWeight:900}}>{fmt(totalMes)}</div>
            <div style={{fontSize:12,color:C.textDim}}>plan. <span style={{fontWeight:700}}>{fmt(totalPlan)}</span></div>
          </div>
        </div>
        <div style={{marginTop:10}}><ToggleBtn open={open} onClick={()=>setOpen(o=>!o)} label="Ver reservas"/></div>
      </div>

      {!open ? null : rows.length===0 ? (
        <div style={{padding:"24px 12px",textAlign:"center"}}>
          <div style={{fontSize:28,marginBottom:6}}>📭</div>
          <div style={{color:C.textFaint,fontSize:13,fontStyle:"italic"}}>
            Nenhuma reserva — use “Adicionar Lançamento” › Reserva
          </div>
        </div>
      ) : (<>
        {/* Cabeçalho das colunas */}
        <div style={{display:"grid",gridTemplateColumns:grid,gap:10,padding:"9px 12px",background:"#05080f",
          fontSize:11,color:C.textDim,fontWeight:700,letterSpacing:0.6}}>
          <span>ITEM</span><span style={{paddingLeft:6}}>REALIZADO</span>
        </div>
        {rows.map((r,i)=>(
          <ReservaRow key={r.key} row={r} last={i===rows.length-1} onUpdate={onUpdate} onDelete={onDelete}/>
        ))}
      </>)}
    </div>
  );
}

// ─── Month Panel ──────────────────────────────────────────────────────────────
function MonthPanel({ monthData, monthIdx, year, onUpdateMonth, cumPlanned, cumActual, allYearData, onUpdateYear,
                      nextMonthData, nextLabel, onSyncCC, recentCats, reserveAcum }) {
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
  const alertColor = expPct>100?C.red:expPct>=90?C.orange:expPct>=75?C.yellow:C.green;

  const add = () => {
    if(!desc||!val) return;
    const v   = parseFloat(val);
    const key = KEY[addType];

    // Cria o lançamento para o mês m.
    // Todos os tipos (inclusive Reserva) entram só como PLANEJADOS (actual:null).
    // A reserva só acumula quando for realizada (botão ✓ ou ✎ no bloco Reservas).
    const mkEntry = (m) => ({
      id:uid(), desc:desc.trim(), planned:v, recurrent:repeat, actual:null,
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

  // Sugestões de tipo de reserva: padrão + tipos já usados
  const reservaTypes = [...new Set([...CATS.reserva, ...Object.values(reserveAcum||{}).map(r=>r.name)])];
  const typeLabel = {receita:"esta receita", despesa:"esta despesa", reserva:"esta reserva"}[addType];

  const barData = [...monthData.despesas]
    .sort((a,b)=>(b.actual!=null?b.actual:b.planned)-(a.actual!=null?a.actual:a.planned))
    .map(d=>({
      name:d.desc.length>10?d.desc.slice(0,9)+"…":d.desc,
      Planejado:d.planned, Realizado:d.actual!=null?d.actual:d.planned,
    }));

  const remainingMonths = 11 - monthIdx;
  // Blocos Receitas/Despesas começam recolhidos
  const [openTbl,setOpenTbl] = useState({receita:false, despesa:false});
  const toggleTbl = t => setOpenTbl(o=>({...o,[t]:!o[t]}));

  return (
    <div className="fade-up">
      {/* Credit Card Widget - always at the top */}
      <CreditCardWidget monthData={monthData}
        nextMonthData={nextMonthData} nextLabel={nextLabel} onSyncCC={onSyncCC}
        recentCats={recentCats}/>

      <BalanceHero planned={stats.planned} actual={stats.actual}
        cumPlanned={cumPlanned} cumActual={cumActual} monthLabel={MONTHS[monthIdx]}
        reserveAcum={reserveAcum} monthReservas={monthData.reservas||[]}/>

      {/* Control card */}
      <div style={{...glassCard(alertColor,{marginBottom:18})}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:18}}>
          <div style={{display:"flex",alignItems:"center",gap:12}}>
            <div style={{width:40,height:40,borderRadius:12,background:`${alertColor}22`,
              display:"flex",alignItems:"center",justifyContent:"center",fontSize:20,
              boxShadow:`0 2px 10px ${alertColor}33`}}>
              {expPct>=100?"🚨":expPct>=90?"⚠️":expPct>=75?"🔔":"✅"}
            </div>
            <div>
              <div style={{fontSize:15,color:C.text,fontWeight:800}}>Controle de Gastos</div>
              <div style={{fontSize:13,color:C.textDim}}>{MONTHS_FULL[monthIdx]}</div>
            </div>
          </div>
          <StatusPill actual={stats.tAE} planned={stats.tPE} isReceita={false}/>
        </div>
        <ProgressBar actual={stats.tAR} planned={stats.tPR} label="Receitas realizadas" ico="💰" isReceita={true}/>
        <ProgressBar actual={stats.tAE} planned={stats.tPE} label="Despesas realizadas" ico="💸" isReceita={false}/>
      </div>

      {/* Add entry - acima das tabelas com destaque */}
      {!showAdd ? (
        <button onClick={()=>setShowAdd(true)} className="btn-hover"
          style={{width:"100%",padding:"18px",
          background:`${C.surface}`,
          border:`2px dashed ${C.border}`,borderRadius:14,
          color:C.textDim,fontSize:16,fontWeight:700,cursor:"pointer",
          fontFamily:"inherit",display:"flex",alignItems:"center",justifyContent:"center",gap:10,
          marginBottom:14,transition:"all .2s",letterSpacing:0.3}}>
          <span style={{fontSize:22,lineHeight:1}}>＋</span> Adicionar Lançamento
        </button>
      ) : (
        <div style={{background:C.card,border:`1px solid ${C.blue}44`,
          borderRadius:16,padding:"20px",marginBottom:14}} className="fade-up">

          {/* Header */}
          <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:18}}>
            <span style={{fontSize:20}}>✏️</span>
            <span style={{fontSize:15,color:C.text,fontWeight:800}}>Novo Lançamento</span>
          </div>

          {/* Row 1: tipo + descrição + valor */}
          <div className="add-form-row" style={{display:"flex",gap:12,flexWrap:"wrap",marginBottom:14}}>
            <div style={{display:"flex",flexDirection:"column",gap:5}}>
              <label style={{fontSize:12,color:C.textDim,fontWeight:700,letterSpacing:0.5}}>TIPO</label>
              <select value={addType} onChange={e=>setAddType(e.target.value)} style={inp({cursor:"pointer",minWidth:140})}>
                <option value="receita">💰 Receita</option>
                <option value="despesa">💸 Despesa</option>
                <option value="reserva">🏦 Reserva</option>
              </select>
            </div>

            <div style={{display:"flex",flexDirection:"column",gap:5,flex:1,minWidth:140}}>
              <label style={{fontSize:12,color:C.textDim,fontWeight:700,letterSpacing:0.5}}>DESCRIÇÃO</label>
              <div style={{display:"flex",alignItems:"center",gap:8,
                background:C.surface,border:`1px solid ${C.border}`,borderRadius:10,padding:"0 12px"}}>
                <span style={{fontSize:20,flexShrink:0}}>{catIcon(desc)}</span>
                <input list={`nc-${addType}`} value={desc} onChange={e=>setDesc(e.target.value)}
                  placeholder={addType==="reserva"?"Ex: CDB, Amortização...":"Ex: Salário, Nubank..."}
                  style={{background:"transparent",border:"none",outline:"none",color:C.text,
                    fontSize:14,fontFamily:"inherit",padding:"11px 0",flex:1}}/>
                <datalist id={`nc-${addType}`}>
                  {(addType==="reserva" ? reservaTypes : CATS[addType]).map(c=><option key={c} value={c}/>)}
                </datalist>
              </div>
            </div>

            <div style={{display:"flex",flexDirection:"column",gap:5}}>
              <label style={{fontSize:12,color:C.textDim,fontWeight:700,letterSpacing:0.5}}>
                VALOR PLANEJADO
              </label>
              <input type="number" value={val} onChange={e=>setVal(e.target.value)}
                placeholder="R$ 0,00" style={inp({width:160})}
                onKeyDown={e=>e.key==="Enter"&&!repeat&&add()}/>
            </div>
          </div>

          {/* Row 2: repeat toggle */}
          <div style={{background:C.surface,border:`1px solid ${repeat?C.purple+"55":C.border}`,
            borderRadius:12,padding:"14px 16px",marginBottom:16,transition:"border-color .2s"}}>
            <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:repeat?14:0}}>
              {/* Toggle */}
              <div onClick={()=>setRepeat(r=>!r)}
                style={{width:44,height:24,borderRadius:99,cursor:"pointer",
                  background:repeat?C.purple:"#1e2d3d",transition:"background .2s",
                  position:"relative",flexShrink:0}}>
                <div style={{position:"absolute",top:3,left:repeat?22:3,width:18,height:18,
                  borderRadius:99,background:"white",transition:"left .2s",
                  boxShadow:"0 1px 4px #0008"}}/>
              </div>
              <div>
                <div style={{fontSize:14,color:repeat?C.purple:C.textMid,fontWeight:700,display:"flex",alignItems:"center",gap:6}}>
                  🔁 Repetir lançamento
                </div>
                <div style={{fontSize:12,color:C.textFaint}}>
                  Propagar {typeLabel} para os próximos meses
                </div>
              </div>
            </div>

            {repeat && (
              <div style={{display:"flex",gap:12,flexWrap:"wrap",alignItems:"flex-end"}} className="fade-up">
                {/* Radio: N meses ou todos */}
                <div className="repeat-radios" style={{display:"flex",gap:10}}>
                  {[
                    {val:"months", label:"Próximos meses", ico:"📆"},
                    {val:"forever",label:"Todos os meses restantes",ico:"♾️"},
                  ].map(opt=>(
                    <div key={opt.val} onClick={()=>setRepeatMode(opt.val)}
                      style={{display:"flex",alignItems:"center",gap:8,cursor:"pointer",
                        background:repeatMode===opt.val?`${C.purple}18`:C.card,
                        border:`1px solid ${repeatMode===opt.val?C.purple:C.border}`,
                        borderRadius:10,padding:"10px 14px",transition:"all .15s"}}>
                      <div style={{width:16,height:16,borderRadius:99,
                        border:`2px solid ${repeatMode===opt.val?C.purple:C.textDim}`,
                        display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                        {repeatMode===opt.val && (
                          <div style={{width:8,height:8,borderRadius:99,background:C.purple}}/>
                        )}
                      </div>
                      <span style={{fontSize:13,color:repeatMode===opt.val?C.purple:C.textMid,fontWeight:600}}>
                        {opt.ico} {opt.label}
                      </span>
                    </div>
                  ))}
                </div>

                {repeatMode==="months" && (
                  <div style={{display:"flex",flexDirection:"column",gap:5}}>
                    <label style={{fontSize:12,color:C.textDim,fontWeight:700}}>QUANTOS MESES</label>
                    <div style={{display:"flex",gap:6}}>
                      {[1,2,3,4,5,6].filter(n=>n<=remainingMonths).map(n=>(
                        <div key={n} onClick={()=>setRepeatCount(n)}
                          style={{width:36,height:36,borderRadius:9,cursor:"pointer",
                            display:"flex",alignItems:"center",justifyContent:"center",
                            fontSize:13,fontWeight:800,transition:"all .15s",
                            background:repeatCount===n?C.purple:C.card,
                            color:repeatCount===n?"white":C.textMid,
                            border:`1px solid ${repeatCount===n?C.purple:C.border}`}}>
                          {n}
                        </div>
                      ))}
                      {remainingMonths>6 && (
                        <input type="number" value={repeatCount}
                          onChange={e=>setRepeatCount(Math.min(parseInt(e.target.value)||1,remainingMonths))}
                          style={inp({width:64,padding:"6px 10px",fontSize:13})}
                          min={1} max={remainingMonths}/>
                      )}
                    </div>
                    <div style={{fontSize:11,color:C.textFaint}}>
                      Será adicionado em: {MONTHS.slice(monthIdx+1,monthIdx+1+repeatCount).join(", ")||"—"}
                    </div>
                  </div>
                )}

                {repeatMode==="forever" && remainingMonths>0 && (
                  <div style={{fontSize:13,color:C.purple,fontWeight:700,
                    background:C.purpleDim,border:`1px solid ${C.purple}33`,
                    borderRadius:9,padding:"8px 14px",display:"flex",alignItems:"center",gap:6}}>
                    ♾️ Será adicionado em todos os meses: {MONTHS.slice(monthIdx+1).join(", ")}
                  </div>
                )}

                {remainingMonths===0 && (
                  <div style={{fontSize:13,color:C.textDim,fontStyle:"italic"}}>
                    Dezembro é o último mês — sem meses seguintes para repetir.
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Actions */}
          <div style={{display:"flex",gap:10}}>
            <button onClick={add} className="btn-hover"
              style={{background:C.greenDim,border:`1px solid ${C.green}55`,borderRadius:11,
              color:C.green,padding:"11px 22px",cursor:"pointer",fontFamily:"inherit",
              fontSize:14,fontWeight:900,display:"flex",alignItems:"center",gap:8}}>
              ✓ {repeat?"Adicionar e Repetir":"Adicionar"}
            </button>
            <button onClick={()=>{setShowAdd(false);setRepeat(false);}} className="btn-hover"
              style={{background:"transparent",border:`1px solid ${C.border}`,borderRadius:11,
              color:C.textMid,padding:"11px 16px",cursor:"pointer",fontFamily:"inherit",fontSize:14}}>
              Cancelar
            </button>
          </div>
        </div>
      )}

      {/* Tables */}
      <div className="tables-grid" style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:14,marginBottom:14,alignItems:"start"}}>
        {[
          {type:"receita",label:"Receitas",ico:"💰",items:[...monthData.receitas].sort((a,b)=>(b.actual??b.planned)-(a.actual??a.planned)),color:C.green,tp:stats.tPR,ta:stats.tAR_only},
          {type:"despesa",label:"Despesas",ico:"💸",items:[...monthData.despesas].sort((a,b)=>(b.actual??b.planned)-(a.actual??a.planned)),color:C.red,  tp:stats.tPE,ta:stats.tAE_only},
        ].map(({type,label,ico,items,color,tp,ta})=>(
          <div key={type} style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,overflow:"hidden",minWidth:0}}>
            {/* Cabeçalho: total realizado em destaque + plan.; botão "Ver ..." embaixo */}
            <div style={{background:`${color}0d`,padding:"14px 16px",borderBottom:openTbl[type]?`1px solid ${C.border}`:"none"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                <div style={{display:"flex",alignItems:"center",gap:8}}>
                  <span style={{fontSize:20}}>{ico}</span>
                  <span style={{color,fontSize:13,fontWeight:900,letterSpacing:0.5}}>{label.toUpperCase()}</span>
                </div>
                <div style={{textAlign:"right"}}>
                  <div style={{color,fontSize:16,fontWeight:900}}>{fmt(ta)}</div>
                  <div style={{fontSize:12,color:C.textDim}}>plan. <span style={{color:C.textDim,fontWeight:700}}>{fmt(tp)}</span></div>
                </div>
              </div>
              <div style={{marginTop:10}}>
                <ToggleBtn open={openTbl[type]} onClick={()=>toggleTbl(type)} label={`Ver ${label.toLowerCase()}`}/>
              </div>
            </div>
            {/* Tabela só aparece com o bloco aberto */}
            {openTbl[type] && <table className="entry-table" style={{width:"100%",borderCollapse:"collapse",tableLayout:"fixed"}}>
              <colgroup>
                <col className="entry-col-item" style={{width:"36%"}}/><col className="entry-col-plan" style={{width:"20%"}}/>
                <col className="entry-col-real" style={{width:"25%"}}/><col className="entry-col-status" style={{width:"19%"}}/>
              </colgroup>
              <thead>
                <tr style={{background:"#05080f"}}>
                  {[["Item",""],["Planejado","col-planejado"],["Realizado",""],["Status","col-status"]].map(([h,cls])=>(
                    <th key={h} className={cls} style={{padding:"9px 12px",textAlign:"left",fontSize:11,
                      color:C.textDim,fontWeight:700,letterSpacing:0.6,textTransform:"uppercase"}}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {items.length===0 && (
                  <tr><td colSpan={4} style={{padding:"28px 12px",textAlign:"center"}}>
                    <div style={{fontSize:32,marginBottom:8}}>📭</div>
                    <div style={{color:C.textFaint,fontSize:13,fontStyle:"italic"}}>Nenhum lançamento</div>
                  </td></tr>
                )}
                {items.map(entry=>(
                  <EntryRow key={entry.id} entry={entry} type={type}
                    onUpdate={(id,ch)=>updEntry(type,id,ch)}
                    onDelete={id=>delEntry(type,id)}/>
                ))}
              </tbody>
            </table>}
          </div>
        ))}
      </div>

      {/* Reservas: abaixo de Receitas/Despesas, com saldo acumulado por tipo */}
      <ReservaBlock monthData={monthData} reserveAcum={reserveAcum} monthLabel={MONTHS[monthIdx]}
        onUpdate={(id,ch)=>updEntry("reserva",id,ch)}
        onDelete={ids=>delEntry("reserva",ids)}/>

      {/* Chart */}
      {monthData.despesas.length>0 && (
        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:"18px 20px"}} className="fade-up">
          <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:14}}>
            <span style={{fontSize:20}}>📊</span>
            <span style={{fontSize:13,color:C.textMid,fontWeight:800,letterSpacing:0.6,textTransform:"uppercase"}}>
              Distribuição de Despesas
            </span>
          </div>
          <ResponsiveContainer width="100%" height={170}>
            <BarChart data={barData} margin={{top:4,right:4,left:0,bottom:0}}>
              <CartesianGrid strokeDasharray="3 3" stroke="#0a1628"/>
              <XAxis dataKey="name" tick={isMobile?false:{fill:C.textDim,fontSize:12}} axisLine={false} tickLine={false}/>
              <YAxis tick={{fill:C.textDim,fontSize:11}} tickFormatter={fmtK} axisLine={false} tickLine={false}/>
              <Tooltip formatter={v=>fmt(v)} cursor={{fill:"#1e3a5f22"}}
                contentStyle={{background:C.card,border:`1px solid ${C.border}`,borderRadius:10,fontSize:13}}/>
              <Bar dataKey="Planejado" fill="#1e3a5f" radius={[5,5,0,0]}/>
              <Bar dataKey="Realizado" fill={C.red} radius={[5,5,0,0]}/>
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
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
    { key:"rec", label:"Receitas", ico:"💰", color:C.green, goodIfAbove:true,
      real:sum(r=>r.tAR), planAno:sum(r=>r.tPR), planPeriodo:sum(r=>r.tPR,isPast) },
    { key:"desp", label:"Despesas", ico:"💸", color:C.red, goodIfAbove:false,
      real:sum(r=>r.tAE), planAno:sum(r=>r.tPE), planPeriodo:sum(r=>r.tPE,isPast) },
    { key:"res", label:"Reservas", ico:"🏦", color:C.cyan, goodIfAbove:true,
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
  const catColors=[C.blue,C.purple,"#fb923c","#fbbf24","#e879f9","#34d399","#f472b6","#a78bfa","#60a5fa","#4ade80"];

  return (
    <div className="fade-up">
      {/* ── Bloco único: Receitas, Despesas e Reservas (realizado × planejado) ── */}
      <div style={{...glassCard(C.green,{marginBottom:22})}}>
        <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:16}}>
          <div style={{width:36,height:36,borderRadius:11,background:`${C.green}25`,
            display:"flex",alignItems:"center",justifyContent:"center",fontSize:20}}>📈</div>
          <span style={{fontSize:12,color:C.green,fontWeight:800,letterSpacing:1,textTransform:"uppercase"}}>
            Realizado no ano · {year}
          </span>
        </div>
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
                <div style={{fontSize:12,color:C.textDim,fontWeight:800,letterSpacing:0.8,marginBottom:6}}>
                  {m.ico} {m.label.toUpperCase()}
                </div>
                {/* Realizado até agora em destaque */}
                <div className="card-value" style={{fontSize:30,fontWeight:900,lineHeight:1.1,color:m.color,
                  textShadow:`0 0 20px ${m.color}44`}}>{fmt(m.real)}</div>
                {/* Planejado no ano + % atingido + sinal do período */}
                <div style={{fontSize:13,color:C.textMid,fontWeight:600,marginTop:8,display:"flex",
                  alignItems:"center",gap:6,flexWrap:"wrap"}}>
                  <span>Planejado ano: <span style={{color:C.textDim,fontWeight:800}}>{fmt(m.planAno)}</span></span>
                  <span style={{color:ok?C.green:C.red,fontWeight:800,whiteSpace:"nowrap"}}
                    title={`Planejado até agora: ${fmt(m.planPeriodo)}`}>
                    ({pctAno.toFixed(0)}%) {semPlano ? "➖" : ok ? "✅" : "⚠️"}
                  </span>
                </div>
                {/* Referência do período, para entender o sinal */}
                {!semPlano && (
                  <div style={{fontSize:11,color:C.textFaint,marginTop:3}}>
                    plan. até agora {fmt(m.planPeriodo)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div style={{marginBottom:18}}>
        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,padding:"18px 20px"}}>
          <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:14}}>
            <span style={{fontSize:20}}>📈</span>
            <span style={{fontSize:12,color:C.textMid,fontWeight:800,letterSpacing:0.6,textTransform:"uppercase"}}>Saldo Acumulado</span>
          </div>
          <ResponsiveContainer width="100%" height={200}>
            <AreaChart data={areaData} margin={{top:4,right:4,left:0,bottom:0}}>
              <defs>
                <linearGradient id="gP" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={C.blue} stopOpacity={0.3}/><stop offset="95%" stopColor={C.blue} stopOpacity={0}/>
                </linearGradient>
                <linearGradient id="gA" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={C.purple} stopOpacity={0.3}/><stop offset="95%" stopColor={C.purple} stopOpacity={0}/>
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="#0a1628"/>
              <XAxis dataKey="name" tick={isMobile?false:{fill:C.textDim,fontSize:12}} axisLine={false} tickLine={false}/>
              <YAxis tick={{fill:C.textDim,fontSize:11}} tickFormatter={fmtK} axisLine={false} tickLine={false}/>
              <ReferenceLine y={0} stroke={C.border} strokeDasharray="3 3"/>
              {/* Tooltip ignora meses futuros sem "Acum. Real." */}
              <Tooltip formatter={v=>v==null?"—":fmt(v)} contentStyle={{background:C.card,border:`1px solid ${C.border}`,borderRadius:10,fontSize:13}}/>
              <Legend iconType="circle" wrapperStyle={{fontSize:12,color:C.textMid}}/>
              <Area type="monotone" dataKey="Acum. Plan." stroke={C.blue} fill="url(#gP)" strokeWidth={2} strokeDasharray="5 5" dot={false}/>
              {/* connectNulls=false: a linha termina no mês corrente */}
              <Area type="monotone" dataKey="Acum. Real." stroke={C.purple} fill="url(#gA)" strokeWidth={2}
                dot={{r:3,fill:C.purple}} connectNulls={false}/>
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* ── Resumo Mensal: fechado por padrão, abre com "Ver mais" ── */}
      <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,overflow:"hidden"}}>
        <div style={{padding:"14px 16px",borderBottom:showResumo?`1px solid ${C.border}`:"none",
          display:"flex",alignItems:"center",justifyContent:"space-between",gap:8,flexWrap:"wrap"}}>
          <div style={{display:"flex",alignItems:"center",gap:8}}>
            <span style={{fontSize:20}}>📋</span>
            <span style={{fontSize:12,color:C.textMid,fontWeight:800,letterSpacing:0.6,textTransform:"uppercase"}}>
              Resumo Mensal
            </span>
          </div>
          <button onClick={()=>setShowResumo(s=>!s)} className="btn-hover"
            style={{background:C.blueDim,border:`1px solid ${C.blue}44`,borderRadius:9,
            color:C.blue,padding:"7px 13px",cursor:"pointer",fontSize:13,fontWeight:800,
            display:"flex",alignItems:"center",gap:5}}>
            {showResumo?"▲ Recolher":"▼ Ver mais"}
          </button>
        </div>
        {showResumo && (
          // Tabela sem largura mínima: cabe na tela do celular (nome do mês abreviado)
          <table style={{width:"100%",borderCollapse:"collapse",tableLayout:"auto"}}>
            <thead>
              <tr style={{background:"#05080f"}}>
                {["📅 Mês","Saldo Real.","💸 Gastos"].map(h=>(
                  <th key={h} style={{padding:isMobile?"10px 10px":"11px 14px",textAlign:"left",fontSize:11,
                    color:C.textDim,fontWeight:700,letterSpacing:0.6,whiteSpace:"nowrap"}}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r,i)=>{
                const isFuture = isFutureMonth(year, i);
                // Saldo Real. = Receitas realizadas − Despesas realizadas (sem reservas)
                const saldoReal = r.tAR - r.tAE;
                const colVal  = isFuture ? C.textFaint : (saldoReal>=0 ? C.green : C.red);
                const pad = isMobile?"11px 10px":"12px 14px";
                return (
                  <tr key={i} className="row-hover" style={{borderBottom:`1px solid ${C.border}1a`,
                    opacity: isFuture ? 0.55 : 1}}>
                    <td style={{padding:pad,color:isFuture?C.textDim:C.text,fontWeight:700,fontSize:14,whiteSpace:"nowrap"}}>
                      {isMobile?MONTHS[i]:MONTHS_FULL[i]}
                      {isFuture && <span style={{fontSize:10,color:C.textFaint,marginLeft:6}}>planejado</span>}
                    </td>
                    <td style={{padding:pad,fontSize:14,fontWeight:700,color:colVal,whiteSpace:"nowrap"}}>{fmt(saldoReal)}</td>
                    <td style={{padding:pad}}>
                      {isFuture
                        ? <span style={{color:C.textFaint,fontSize:12}}>—</span>
                        : r.tPE>0
                          ? <StatusPill actual={r.tAE} planned={r.tPE} isReceita={false}/>
                          : <span style={{color:C.border,fontSize:12}}>—</span>}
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
        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:16,overflow:"hidden",marginTop:18}}>
          <div style={{padding:"14px 20px",borderBottom:`1px solid ${C.border}`,
            display:"flex",alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",gap:10}}>
            <div style={{display:"flex",alignItems:"center",gap:8}}>
              <span style={{fontSize:20}}>💳</span>
              <span style={{fontSize:12,color:C.textMid,fontWeight:800,letterSpacing:0.6,textTransform:"uppercase"}}>
                Cartão de Crédito — Gastos por Categoria no Ano
              </span>
            </div>
            <div style={{display:"flex",alignItems:"center",gap:10}}>
              <span style={{fontSize:12,color:C.textDim,fontWeight:600}}>Total:</span>
              <span style={{fontSize:18,fontWeight:900,color:C.red}}>{fmt(ccTotal)}</span>
            </div>
          </div>
          <div style={{padding:"18px 20px",display:"flex",flexDirection:"column",gap:14}}>
            {ccCats.map(({cat,val,pct},idx)=>{
              const color=catColors[idx%catColors.length];
              return (
                <div key={cat}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6}}>
                    <div style={{display:"flex",alignItems:"center",gap:8}}>
                      <div style={{width:10,height:10,borderRadius:99,background:color,flexShrink:0}}/>
                      <span style={{fontSize:14,color:C.textMid,fontWeight:600}}>{cat}</span>
                    </div>
                    <div style={{display:"flex",alignItems:"center",gap:14}}>
                      <span style={{fontSize:13,color:C.textDim,fontWeight:700,
                        background:`${color}18`,border:`1px solid ${color}33`,
                        borderRadius:99,padding:"2px 10px"}}>
                        {pct.toFixed(0)}%
                      </span>
                      <span style={{fontSize:15,fontWeight:900,color:C.red,minWidth:90,textAlign:"right"}}>
                        {fmt(val)}
                      </span>
                    </div>
                  </div>
                  <div style={{background:"#050a12",borderRadius:99,height:7,overflow:"hidden"}}>
                    <div style={{width:`${pct}%`,
                      background:`linear-gradient(90deg,${color}88,${color})`,
                      height:"100%",borderRadius:99,
                      transition:"width .65s cubic-bezier(.4,0,.2,1)",
                      boxShadow:`0 0 8px ${color}44`}}/>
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
export default function App() {
  const today = new Date();
  const [view,setView]     = useState("month");
  const [year,setYear]     = useState(today.getFullYear());
  const [month,setMonth]   = useState(today.getMonth());
  const [data,setData]     = useState({});
  const [loaded,setLoaded] = useState(false);

  useEffect(() => {
  async function loadData() {
    const { data: row, error } = await supabase
      .from("app_state")
      .select("data")
      .eq("id", "moneycheck")
      .single();

    if (error && error.code !== "PGRST116") {
      console.error("Erro ao carregar dados:", error);
    }

    if (row?.data) {
      setData(row.data);
    }

    setLoaded(true);
  }

  loadData();
}, []);

useEffect(() => {
  if (!loaded) return;

  async function saveData() {
    const { error } = await supabase
      .from("app_state")
      .upsert({
        id: "moneycheck",
        data,
        updated_at: new Date().toISOString()
      });

    if (error) {
      console.error("Erro ao salvar dados:", error);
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

  // Mês em que cai a fatura do cartão: o seguinte, virando o ano em dezembro
  const nextYear     = month===11 ? year+1 : year;
  const nextMonthIdx = (month+1)%12;
  const nextMd       = (data[nextYear]||emptyYear()).months[nextMonthIdx]||emptyMonth();
  const nextLabel    = `${MONTHS[nextMonthIdx]}/${String(nextYear).slice(2)}`;

  // Saldo em Conta acumulado (cruza anos) e saldo das reservas por tipo até o mês aberto
  const {cumPlanned,cumActual} = calcCumulativeAll(data,year,month);
  const reserveAcum = reserveBalances(data,year,month);

  if(!loaded) return(
    <div style={{display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",
      height:"100vh",background:C.bg,gap:16}}>
      <div style={{fontSize:52,animation:"pulse 1.5s infinite"}}>💰</div>
      <div style={{color:C.textDim,fontFamily:"monospace",fontSize:16,letterSpacing:2,fontWeight:700}}>CARREGANDO…</div>
    </div>
  );

  return (
    <>
      <style>{STYLES}</style>
      <div style={{minHeight:"100vh",background:C.bg,
        fontFamily:"'DM Mono','IBM Plex Mono','Courier New',monospace",
        color:C.text,boxSizing:"border-box"}}>

        {/* ── Header ── */}
        <div style={{background:`${C.surface}f2`,borderBottom:`1px solid ${C.border}`,
          padding:"0 20px",position:"sticky",top:0,zIndex:200,
          display:"flex",alignItems:"center",gap:14,height:60,backdropFilter:"blur(14px)"}}>
          <div style={{display:"flex",alignItems:"center",gap:10}}>
            <div style={{width:36,height:36,borderRadius:11,
              background:"linear-gradient(135deg,#4ade80,#3b82f6)",
              display:"flex",alignItems:"center",justifyContent:"center",
              fontSize:19,boxShadow:"0 4px 14px #4ade8055"}}>💰</div>
            <div>
              <div style={{fontWeight:900,fontSize:16,color:C.text,letterSpacing:-0.5,lineHeight:1.1}}>FLUXO</div>
              <div style={{fontSize:10,color:C.textFaint,fontWeight:800,letterSpacing:1.5}}>CAIXA PESSOAL</div>
            </div>
          </div>
          <div style={{flex:1}}/>
          {/* Year */}
          <div className="header-year" style={{display:"flex",alignItems:"center",gap:8,background:C.card,
            border:`1px solid ${C.border}`,borderRadius:12,padding:"5px 12px"}}>
            <button onClick={()=>setYear(y=>y-1)} className="btn-hover"
              style={{background:"none",border:"none",color:C.textMid,cursor:"pointer",fontSize:20,padding:"0 2px"}}>‹</button>
            <span style={{color:C.text,fontWeight:900,fontSize:16,minWidth:42,textAlign:"center"}}>{year}</span>
            <button onClick={()=>setYear(y=>y+1)} className="btn-hover"
              style={{background:"none",border:"none",color:C.textMid,cursor:"pointer",fontSize:20,padding:"0 2px"}}>›</button>
          </div>
          {/* View toggle */}
          <div style={{display:"flex",background:C.card,border:`1px solid ${C.border}`,borderRadius:12,padding:3}}>
            {[["month","📅 Mensal"],["annual","📊 Anual"]].map(([v,l])=>(
              <button key={v} onClick={()=>setView(v)} className="btn-hover" style={{
                background:view===v?`${C.green}20`:"transparent",
                border:view===v?`1px solid ${C.green}44`:"1px solid transparent",
                color:view===v?C.green:C.textDim,
                borderRadius:9,padding:"7px 14px",cursor:"pointer",
                fontFamily:"inherit",fontSize:12,fontWeight:800,letterSpacing:0.3,transition:"all .2s"
              }}>{l}</button>
            ))}
          </div>
        </div>

        {/* ── Month tabs ── */}
        {view==="month" && (
          <div style={{background:`${C.surface}dd`,borderBottom:`1px solid ${C.border}`,scrollbarWidth:"none"}}>
            {/* Year selector — mobile only */}
            <div className="mobile-year-row" style={{display:"none",alignItems:"center",justifyContent:"center",
              gap:8,padding:"8px 20px 0",borderBottom:`1px solid ${C.border}22`}}>
              <button onClick={()=>setYear(y=>y-1)} className="btn-hover"
                style={{background:"none",border:"none",color:C.textMid,cursor:"pointer",fontSize:22,padding:"0 4px",lineHeight:1}}>‹</button>
              <span style={{color:C.text,fontWeight:900,fontSize:15,minWidth:46,textAlign:"center"}}>{year}</span>
              <button onClick={()=>setYear(y=>y+1)} className="btn-hover"
                style={{background:"none",border:"none",color:C.textMid,cursor:"pointer",fontSize:22,padding:"0 4px",lineHeight:1}}>›</button>
            </div>
            <div style={{display:"flex",overflowX:"auto",padding:"0 20px",scrollbarWidth:"none"}}>
            {MONTHS.map((m,i)=>{
              const s=calcMonthForDisplay(yd.months[i]||emptyMonth(), year, i);
              const hasData=(yd.months[i]?.receitas?.length||0)+(yd.months[i]?.despesas?.length||0)+(yd.months[i]?.reservas?.length||0)>0;
              const isActive=month===i;
              const isToday=i===today.getMonth()&&year===today.getFullYear();
              return (
                <button key={i} onClick={()=>setMonth(i)} className="btn-hover" style={{
                  background:isActive?`${C.green}0e`:"transparent",border:"none",
                  borderBottom:isActive?`2px solid ${C.green}`:"2px solid transparent",
                  color:isActive?C.green:C.textFaint,
                  padding:"10px 14px",cursor:"pointer",fontFamily:"inherit",
                  fontSize:11,fontWeight:isActive?900:600,letterSpacing:0.5,
                  display:"flex",flexDirection:"column",alignItems:"center",gap:3,
                  transition:"all .2s",minWidth:54,flexShrink:0,position:"relative"
                }}>
                  {isToday&&<span style={{position:"absolute",top:5,right:5,width:5,height:5,
                    borderRadius:99,background:C.green,animation:"glow 2s infinite"}}/>}
                  {m}
                  {hasData&&(
                    <span style={{fontSize:10,fontWeight:800,
                      color:s.actual>=0?C.green:C.red,
                      background:s.actual>=0?C.greenDim:C.redDim,
                      borderRadius:99,padding:"1px 6px"}}>
                      {s.actual>=0?"+":""}{fmtK(s.actual)}
                    </span>
                  )}
                </button>
              );
            })}
            </div>
          </div>
        )}

        {/* ── Content ── */}
        <div className="content-pad" style={{padding:"24px 20px",maxWidth:1100,margin:"0 auto"}}>
          {view==="month" ? (
            <>
              <div className="month-title-block" style={{display:"flex",alignItems:"center",gap:14,marginBottom:22}}>
                <div style={{width:44,height:44,borderRadius:13,
                  background:`linear-gradient(135deg,${C.green}30,${C.blue}20)`,
                  border:`1px solid ${C.green}30`,
                  display:"flex",alignItems:"center",justifyContent:"center",fontSize:22}}>📅</div>
                <div>
                  <h2 style={{margin:0,fontSize:22,fontWeight:900,color:C.text,letterSpacing:-0.5}}>
                    {MONTHS_FULL[month]} {year}
                  </h2>
                  <span style={{fontSize:12,color:C.textDim,fontWeight:700,letterSpacing:0.8}}>
                    PLANEJADO & REALIZADO
                  </span>
                </div>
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
                onSyncCC={(cur,nxt)=>updMonths([
                  {y:year,     m:month,        md:cur},   // mês atual (gastos do cartão)
                  {y:nextYear, m:nextMonthIdx, md:nxt},   // mês da fatura (realizado/previsto)
                ])}
              />
            </>
          ) : (
            <>
              <div className="month-title-block" style={{display:"flex",alignItems:"center",gap:14,marginBottom:22}}>
                <div style={{width:44,height:44,borderRadius:13,
                  background:`linear-gradient(135deg,${C.purple}30,${C.blue}20)`,
                  border:`1px solid ${C.purple}30`,
                  display:"flex",alignItems:"center",justifyContent:"center",fontSize:22}}>📊</div>
                <div style={{flex:1,minWidth:0}}>
                  <div style={{display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}>
                    <h2 style={{margin:0,fontSize:22,fontWeight:900,color:C.text,letterSpacing:-0.5}}>
                      Visão Anual — {year}
                    </h2>
                    {/* Year controls — annual view mobile only */}
                    <div className="mobile-annual-year" style={{display:"none",alignItems:"center",gap:4,
                      background:C.card,border:`1px solid ${C.border}`,borderRadius:10,padding:"3px 8px"}}>
                      <button onClick={()=>setYear(y=>y-1)} className="btn-hover"
                        style={{background:"none",border:"none",color:C.textMid,cursor:"pointer",fontSize:20,padding:"0 2px",lineHeight:1}}>‹</button>
                      <button onClick={()=>setYear(y=>y+1)} className="btn-hover"
                        style={{background:"none",border:"none",color:C.textMid,cursor:"pointer",fontSize:20,padding:"0 2px",lineHeight:1}}>›</button>
                    </div>
                  </div>
                  <span style={{fontSize:12,color:C.textDim,fontWeight:700,letterSpacing:0.8}}>
                    RESUMO & PROJEÇÕES
                  </span>
                </div>
              </div>
              <AnnualView yearData={yd} year={year} allData={data}/>
            </>
          )}
        </div>
      </div>
    </>
  );
}
