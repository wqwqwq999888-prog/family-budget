/* Planning and dated account movements share the existing backup and sync. */
const planKey = 'hbv4_financial_plan';
let finance = ld(planKey, { opening: null, movements: [], rules: [], plans: [], loans: [], checks: [], prices: [], years: [] });
const todayTW = () => new Date().toLocaleDateString('sv-SE', {timeZone:'Asia/Taipei'});
const monthKey = () => cY + '-' + String(cM + 1).padStart(2, '0');
const endOfMonth = month => month + '-' + new Date(+month.slice(0,4), +month.slice(5), 0).getDate();
const money = value => fmt(Number(value) || 0);
const safe = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const recordId = () => crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)),byte=>byte.toString(16).padStart(2,'0')).join('');
const accountName = id => accts.find(a => String(a.id) === String(id))?.name || '原帳戶';
const totalOf = (rows, amount) => rows.reduce((sum, row) => sum + Number(amount(row) || 0), 0);
const ordering = (a,b) => a.date.localeCompare(b.date) || (a.order ?? 0) - (b.order ?? 0);

function financeSave() {
  sv(planKey, finance);
  if (finance.opening) {
    const balances = accountBalances(todayTW()) || {};
    accts.forEach(a => { a.bal = balances[a.id] ?? 0; });
    syncHoldings();
  }
  pa();
}

function accountBalances(date, movements = finance.movements) {
  if (!finance.opening || date < finance.opening.date) return null;
  const balances = {...finance.opening.accounts};
  movements.filter(m => m.date <= date).sort(ordering).forEach(m => {
    if (m.from) balances[m.from] = (balances[m.from] || 0) - m.amount;
    if (m.to) balances[m.to] = (balances[m.to] || 0) + m.amount;
  });
  return balances;
}

function checkMovements(add, remove = []) {
  if (!finance.opening) throw Error('請先核對帳戶與持股起始餘額');
  const original = finance.movements.filter(m => !remove.includes(m.id));
  const proposed = [...original, ...add].sort(ordering);
  const balances = {...finance.opening.accounts};
  const quantities = Object.fromEntries(finance.opening.stocks.map(s => [s.id, s.shares]));
  for (const m of proposed) {
    if (!m.date || m.date < finance.opening.date) throw Error('交易日期早於起始餘額日');
    if (m.from) {
      const available = balances[m.from] || 0;
      if (available < m.amount) throw Error(m.date + ' ' + accountName(m.from) + ' 餘額不足，短少 ' + money(m.amount - available) + '。請先補登收入或轉帳。');
      balances[m.from] = available - m.amount;
    }
    if (m.to) balances[m.to] = (balances[m.to] || 0) + m.amount;
    if (m.stock) {
      quantities[m.stock] = (quantities[m.stock] || 0) + m.shares;
      if (quantities[m.stock] < 0) throw Error(m.date + ' 持股不足，請先核對買賣紀錄');
    }
    if (m.source) {
      const source = proposed.find(s => s.id === m.source);
      const allocated = totalOf(proposed.filter(s => s.source === m.source), s => s.fundAmount ?? s.amount);
      if (!source || source.kind !== 'sell' || source.date > m.date || allocated > source.amount) throw Error('賣股款尚未入帳或可分配金額不足');
    }
  }
  return proposed;
}

function holdingsAt(date) {
  if (!finance.opening || date < finance.opening.date) return null;
  const result = new Map(finance.opening.stocks.map(s => [String(s.id), {...s}]));
  finance.movements.filter(m => m.stock && (m.tradeDate || m.date) <= date).sort((a,b) => (a.tradeDate || a.date).localeCompare(b.tradeDate || b.date) || ordering(a,b)).forEach(m => {
    const s = result.get(String(m.stock)) || {...m.holding, shares:0, cost:0, curVal:0};
    const oldShares = s.shares;
    const unitValue = oldShares ? s.curVal / oldShares : Math.abs(m.amount / m.shares);
    s.shares += m.shares;
    s.cost = m.shares > 0 ? s.cost + m.amount : oldShares ? s.cost * s.shares / oldShares : 0;
    s.curVal = s.shares * unitValue;
    result.set(String(m.stock), s);
  });
  finance.prices.filter(p => p.date <= date).sort(ordering).forEach(p => {
    const s = result.get(String(p.stock));
    if (s) s.curVal = s.shares * p.unitPrice;
  });
  return [...result.values()];
}

function syncHoldings() {
  stocks = holdingsAt(todayTW()) || stocks;
}

function activeRules(month) {
  const map = new Map();
  finance.rules.filter(r => r.month <= month).sort((a,b) => a.month.localeCompare(b.month)).forEach(r => map.set(r.key, r));
  return [...map.values()].filter(r => r.amount > 0);
}

function periodicPlans(month) {
  return activeRules(month).map(r => {
    const date = endOfMonth(month).slice(0,8) + String(Math.min(r.day, +endOfMonth(month).slice(-2))).padStart(2,'0');
    return {...r, id: r.key + ':' + month, date, periodic:true, allocations:[]};
  });
}

function plansFor(month) {
  return [...periodicPlans(month), ...finance.plans.filter(p => p.month === month && p.enabled !== false && !p.draft)];
}

function recordActual(m) {
  const [year, month] = m.date.split('-').map(Number);
  const entryId = nid++;
  if (m.kind === 'income') entries.push({id:entryId, year, month:month-1, date:m.date, type:'income', name:m.name, source:m.incomeSource || financeIncomeSource(m), acct:accountName(m.to), amt:m.amount, note:'', movement:m.id});
  if (m.kind === 'expense') entries.push({id:entryId, year, month:month-1, date:m.date, type:'expense', cat:m.category, acct:accountName(m.from), amt:m.amount, note:m.name, movement:m.id});
}

function autoPost() {
  if (!finance.opening) return;
  const now = todayTW();
  const first = finance.opening.date.slice(0,7);
  const cursor = new Date(first + '-01T00:00:00Z');
  const added = [];
  while (cursor.toISOString().slice(0,7) <= now.slice(0,7)) {
    const month = cursor.toISOString().slice(0,7);
    for (const p of periodicPlans(month)) {
      if (p.kind !== 'income' || !accts.some(a=>String(a.id)===String(p.account)&&!a.archived) || !p.auto || p.date > now || p.date < finance.opening.date || finance.movements.some(m => m.plan === p.id)) continue;
      if (entries.some(e => e.year === +month.slice(0,4) && e.month === +month.slice(5)-1 && e.type === 'income' && (e.name === p.name || (e._auto && financeIncomeSource(e) === (p.incomeSource || financeIncomeSource(p)) && e.acct === accountName(p.account))))) continue;
      added.push({id:'auto:'+p.id,date:p.date,kind:'income',name:p.name,incomeSource:p.incomeSource,amount:p.amount,to:p.account,plan:p.id,order:-1});
    }
    cursor.setUTCMonth(cursor.getUTCMonth()+1);
  }
  if (added.length) {
    finance.movements = checkMovements(added);
    added.forEach(recordActual);
    financeSave();
  }
}

const field = (name,label,type='text',value='',extra='') => '<label>'+safe(label)+'<input name="'+name+'" type="'+type+'" value="'+safe(value)+'" '+extra+'></label>';
const select = (name,label,options,current='') => '<label>'+safe(label)+'<select name="'+name+'"><option value="">請選擇</option>'+options.map(([value,text]) => '<option value="'+safe(value)+'"'+(String(value)===String(current)?' selected':'')+'>'+safe(text)+'</option>').join('')+'</select></label>';
const accountOptions = (current='') => accts.filter(a=>!a.archived || String(a.id)===String(current))
  .map(a => [a.id,a.name+' · '+money(a.bal)+(a.archived?'（已停用）':'')]);
const standardIncomeSources=['游先生','蕭小姐','政府補助','鬥陣買','其他'];
function financeIncomeSource(value) {
  const source=incomeSourceOf(value);
  return source==='育兒津貼'?'政府補助':source==='其他收入'?'其他':source;
}
const incomeSourceField = current => select('incomeSource','收入來源',[...new Set([...standardIncomeSources,current].filter(Boolean))].map(name=>[name,name]),current);
function showIncomeSource(selectName) {
  const form=document.querySelector('#finance-dialog form');
  const kind=form.elements[selectName], source=form.elements.incomeSource;
  const update=()=>{
    const isIncome=!kind || kind.value==='income';
    const label=source.closest('label');
    label.hidden=!isIncome;
    label.style.display=isIncome?'':'none';
    source.disabled=!isIncome;
    source.required=isIncome;
    const auto=form.elements.auto;
    if(auto){
      auto.closest('label').style.display=isIncome?'':'none';
      auto.disabled=!isIncome;
    }
  };
  kind?.addEventListener('change',update);
  update();
}
const financeAction = (action,label) => '<button class="btn-add" type="button" onclick="'+action+'">'+safe(label)+'</button>';
const financeRow = (title, description, buttons='') => '<div class="finance-row"><strong>'+safe(title)+'</strong><div>'+safe(description)+'</div>'+buttons+'</div>';

let previewAbort=new AbortController();
function financeForm(title, markup, save) {
  previewAbort.abort();
  previewAbort=new AbortController();
  const dialog = document.getElementById('finance-dialog');
  dialog.querySelector('h2').textContent = title;
  const form = dialog.querySelector('form');
  form.innerHTML = markup + '<footer class="finance-save"><div role="alert" class="finance-error"></div><button class="btn-add" type="button" data-save>儲存</button></footer>';
  const saveForm = () => {
    const error=form.querySelector('[role=alert]');
    error.textContent='';
    if (!form.reportValidity()) {
      const invalid=form.querySelector(':invalid');
      const label=invalid?.closest('label');
      error.textContent=label?'請檢查「'+label.firstChild.textContent+'」：'+invalid.validationMessage:'請確認必填欄位';
      return;
    }
    try {
      save(Object.fromEntries(new FormData(form)));
    } catch (err) {
      error.textContent = err.message || '儲存失敗，請檢查欄位後再試';
      return;
    }
    dialog.close();
    refreshFinance();
    showToast('已儲存');
  };
  form.querySelector('[data-save]').onclick=saveForm;
  form.onsubmit=event=>{event.preventDefault();saveForm();};
  form.onkeydown=event=>{
    if (event.key==='Enter' && !event.isComposing && event.target.matches('input:not([type=checkbox])')) {
      event.preventDefault();
      saveForm();
    }
  };
  dialog.showModal();
}
function positive(value,label='金額') {
  if (!Number.isFinite(Number(value)) || Number(value) <= 0) throw Error('請填寫有效的'+label);
  return Number(value);
}
function required(value,label) {
  if (!String(value || '').trim()) throw Error('請填寫'+label);
  return value;
}
function account(value,current='') {
  if (!accts.some(a => String(a.id) === String(value) && (!a.archived || String(a.id)===String(current)))) throw Error('請選擇帳戶');
  return value;
}

function openFinanceSetup() {
  financeForm('核對起始餘額', '<p>請輸入起始日交易開始前的餘額。原有持股會作為期初持股，較早的收支保留供查閱。</p>'+field('date','起始日','date',todayTW(),'required')+accts.map(a=>field('a'+a.id,a.name,'number',a.bal,'required min="0" step="0.01"')).join(''), f => {
    if (f.date > todayTW()) throw Error('起始日不可晚於今天');
    finance.opening = {date:f.date,accounts:Object.fromEntries(accts.map(a=>[a.id,Number(f['a'+a.id])])),stocks:stocks.map(s=>({...s}))};
    financeSave();
  });
}

function openRule(key='',legacy=null,initialKind='income') {
  const month = monthKey();
  const old = finance.rules.filter(r=>r.key===key).sort((a,b)=>a.month.localeCompare(b.month)).at(-1) || (legacy && {...legacy,amount:legacy.amt,account:accts.find(a=>a.name===legacy.acct)?.id,kind:'income',auto:true,day:legacy.name.includes('蕭小姐')?10:''});
  const today = todayTW();
  const date = new Date(+today.slice(0,4),+today.slice(5,7),1);
  const next = date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0');
  financeForm('固定收支設定',field('name','名稱','text',old?.name,'required')+
    select('kind','類型',[['income','固定收入'],['expense','固定支出'],['loan','貸款月付']],old?.kind || initialKind)+incomeSourceField(old?.incomeSource||(old?financeIncomeSource(old):''))+
    field('month','生效月份','month',old?next:month,'required')+field('amount','金額（0 元起停止）','number',old?.amount,'required min="0"')+
    field('day','每月幾日','number',old?.day,'required min="1" max="31"')+select('account','入帳／付款帳戶',accountOptions(),old?.account)+
    '<label><input name="auto" type="checkbox" '+(old?.auto?'checked':'')+'>收入到設定日自動入帳</label>', f=>{
      const id = key || recordId();
      if (finance.rules.some(r=>r.key===id && r.month===f.month && finance.movements.some(m=>m.plan===id+':'+f.month))) {
        throw Error('這個月已有實際入帳，請指定下一個生效月');
      }
      const target=account(f.account);
      finance.rules = finance.rules.filter(r=>r.key!==id || r.month!==f.month);
      finance.rules.push({...f,key:id,amount:Number(f.amount),day:Number(f.day),auto:f.kind==='income' && !!f.auto,account:target});
      financeSave();
    });
  showIncomeSource('kind');
  const dialog=document.getElementById('finance-dialog');
  const form=dialog.querySelector('form');
  const kind=form.elements.kind;
  const update=()=>{
    const income=kind.value==='income';
    const loan=kind.value==='loan';
    dialog.querySelector('h2').textContent=income?'固定收入設定':loan?'貸款月付設定':'固定支出設定';
    form.elements.name.placeholder=income?'例如：蕭小姐薪資、育兒津貼':loan?'例如：信用貸款':'例如：房租、網路費';
    form.elements.day.closest('label').firstChild.textContent=income?'每月入帳日':'每月付款日';
    form.elements.account.closest('label').firstChild.textContent=income?'入帳帳戶':'付款帳戶';
  };
  kind.addEventListener('change',update);
  update();
}

function openPlan(id='') {
  const old = finance.plans.find(p=>p.id===id);
  if (old && finance.movements.some(m=>m.plan===id)) return old.kind==='income'?openAllocation(id):undefined;
  financeForm('年度預計大額收支項目',field('name','名稱','text',old?.name,'required')+
    select('kind','類型',[['income','收入'],['expense','支出']],old?.kind || 'income')+incomeSourceField(old?.incomeSource||(old?financeIncomeSource(old):''))+
    field('month','預計月份','month',old?.month || monthKey(),'required')+field('date','已知到期日','date',old?.date)+
    field('amount','預估金額','number',old?.amount,'min="0"')+select('account','預計帳戶（可稍後選）',accountOptions(old?.account),old?.account)+field('newAccount','或新增帳戶／存錢罐')+
    (old?select('enabled','本年度狀態',[['yes','沿用'],['no','取消']],old.enabled===false?'no':'yes'):''),
    f=>{
      if (f.date && !f.date.startsWith(f.month)) throw Error('日期須與預計月份一致');
      if(f.newAccount.trim() && f.account) throw Error('請選擇既有帳戶或填寫新帳戶名稱');
      if(f.newAccount.trim()) {
        const name=f.newAccount.trim();
        if(accts.some(a=>a.name===name)) throw Error('已經有同名的帳戶');
        const created={id:nid++,name,bal:0};
        accts.push(created);
        f.account=String(created.id);
      }
      delete f.newAccount;
      const plan={...old,...f,id:id||recordId(), amount:f.amount===''?null:Number(f.amount),enabled:f.enabled!=='no',draft:old?.draft??false,allocations:old?.allocations||[]};
      finance.plans=finance.plans.filter(p=>p.id!==plan.id).concat(plan);financeSave();
    });
  showIncomeSource('kind');
}

function openAllocation(id) {
  const p=finance.plans.find(x=>x.id===id);
  const pending=p.allocations.filter(a=>!a.movement);
  const row=(a,i)=>'<fieldset>'+select('k'+i,'用途',[['transfer','存入專戶'],['buy','投資買股']],a.kind||'transfer')+
    field('n'+i,'用途名稱','text',a.name)+select('t'+i,'專戶',accountOptions(),a.to)+field('a'+i,'預計金額','number',a.amount,'min="0"')+'</fieldset>';
  financeForm(p.name+' · 規劃用途',pending.concat(Array.from({length:Math.max(1,5-pending.length)},()=>({}))).map(row).join(''), f=>{
    const next=p.allocations.filter(a=>a.movement);
    Object.keys(f).filter(k=>/^a\d+$/.test(k) && Number(f[k])>0).forEach(k=>{
      const i=k.slice(1), kind=f['k'+i];
      next.push({id:recordId(),kind,name:f['n'+i]||(kind==='buy'?'投資買股':accountName(f['t'+i])),to:kind==='transfer'?account(f['t'+i]):'',amount:Number(f[k])});
    });
    p.allocations=next;
    financeSave();
  });
}
const kinds = {income:'收入',expense:'支出',transfer:'轉帳',buy:'買股票',sell:'賣股票',card:'繳卡費',loan:'還貸款'};
const billOptions = () => ccbills.filter(c=>ccOutstanding(c)>0).map(c=>[c.id,c.year+'/'+(c.month+1)+' '+c.name+' · '+money(ccOutstanding(c))]);
const stockOptions = () => stocks.map(s=>[s.id,s.member+' · '+(s.broker||'券商帳戶')+' · '+s.name]);
const loanOptions = () => finance.loans.map(l=>[l.id,l.name]);
const salesOptions = () => finance.movements.filter(m=>m.kind==='sell'&&m.date<=todayTW()).map(m=>[m.id,m.date+' '+m.name+' · 剩 '+money(m.amount-totalOf(finance.movements.filter(x=>x.source===m.id),x=>x.fundAmount ?? x.amount))]);

function chosenPlan(id) {
  return finance.plans.find(p=>p.id===id) || plansFor(id.slice(-7)).find(p=>p.id===id);
}
function openMovement(kind,id='',edit='') {
  const old = finance.movements.find(m=>m.id===edit);
  const p = id ? chosenPlan(id) : null;
  if (!finance.opening) return openFinanceSetup();
  const gets = ['income','transfer','sell'].includes(kind);
  const pays = ['expense','transfer','buy','card','loan'].includes(kind);
  const stock = ['buy','sell'].includes(kind);
  const existingBill = old && ccbills.find(c=>c.id===old.bill);
  const bills = billOptions();
  if(existingBill && !bills.some(([id])=>id===existingBill.id)) bills.push([existingBill.id,existingBill.name]);
  financeForm(kinds[kind],field('date',stock?'交割日':'實際日期','date',old?.date || (monthKey()===todayTW().slice(0,7)?todayTW():endOfMonth(monthKey())),'required')+
    (stock?field('tradeDate','成交日','date',old?.tradeDate || todayTW(),'required'):'')+
    field('name','名稱','text',old?.name || p?.name)+(kind==='income'?incomeSourceField(old?.incomeSource || p?.incomeSource || ((old||p)?financeIncomeSource(old||p):'')):'')+field('amount',stock?'實際交割淨額':'金額','number',old?.amount ?? p?.amount,'required min="0.01" step="0.01"')+
    (gets?select('to','入帳帳戶',accountOptions(old?.to),old?.to || (kind==='income'?p?.account:'')):'')+
    (pays?select('from','扣款帳戶',accountOptions(old?.from),old?.from || p?.account):'')+
    (kind==='expense'?select('category','類別',cats.map(c=>[c,c]),old?.category || (cats.includes(p?.name)?p.name:'')):'')+
    (kind==='card'?select('bill','信用卡帳單',bills,old?.bill):'')+
    (kind==='loan'?select('loan','貸款',loanOptions(),old?.loan)+field('balance','查到的剩餘貸款本金','number',old?.checkedBalance,'min="0" step="0.01"'):'')+
    (stock?select('stock','持股／券商帳戶',stockOptions(),old?.stock)+
      (kind==='buy'?select('member','新增持股成員',MEMBERS.map(m=>[m,m]))+field('broker','新持股券商帳戶')+field('ticker','新持股股票名稱'):'')+
      field('shares','股數','number',old?Math.abs(old.shares):'','required min="1" step="1"'):'')+
    (['expense','card','loan'].includes(kind)?select('source','連結賣股款（選填）',salesOptions(),old?.source)+field('fundAmount','使用賣股款金額（留空表示全額）','number',old?.fundAmount,'min="0.01" step="0.01"'):''),
    f=>{
      const amount=positive(f.amount);
      const m={id:old?.id||recordId(),kind,date:f.date,amount,name:f.name||kinds[kind],order:old?.order??Date.now(),plan:p?.id || old?.plan};
      if (old?.plan && old.kind==='income') {
        const plan=finance.plans.find(p=>p.id===old.plan);
        const assigned=totalOf(finance.movements.filter(m=>plan?.allocations.some(a=>a.id===m.allocation)),m=>m.amount);
        if(assigned>amount || (assigned && m.date!==old.date)) throw Error('這筆收入已有分配，請先核對已完成的分配');
      }
      if (m.date>todayTW() && !stock) throw Error('實際日期不可晚於今天');
      if (gets) m.to=account(f.to,old?.to);
      if(kind==='income') m.incomeSource=f.incomeSource;
      if (old?.kind==='income' && old.to!==m.to && finance.movements.some(x=>x.allocation && finance.plans.find(p=>p.id===old.plan)?.allocations.some(a=>a.id===x.allocation))) throw Error('這筆收入已有分配，請先核對入帳帳戶');
      if(old?.kind==='income' && old.plan && m.date.slice(0,7)!==old.date.slice(0,7) && old.id.startsWith('auto:')) throw Error('固定收入實際入帳須保留原月份');
      if (pays) m.from=account(f.from,old?.from);
      if (m.from && m.from===m.to) throw Error('請選擇不同的轉出與轉入帳戶');
      if (kind==='expense') m.category=required(f.category,'支出類別');
      if (kind==='card') {
        const c=ccbills.find(c=>String(c.id)===f.bill);
        const alreadyPaid=old && c && old.bill===c.id?old.amount:0;
        if (!c || amount>ccOutstanding(c)+alreadyPaid) throw Error('請選擇帳單，金額不得超過未繳款');
        m.bill=c.id;
      }
      if (kind==='loan') {
        if (!finance.loans.some(l=>l.id===f.loan)) throw Error('請先建立貸款');
        m.loan=f.loan;
        if (f.balance!=='') m.checkedBalance=Number(f.balance);
      }
      if (stock) {
        if (f.tradeDate>todayTW() || f.tradeDate>f.date || f.tradeDate<finance.opening.date) throw Error('請核對成交日及交割日');
        let holding=stocks.find(s=>String(s.id)===f.stock);
        if (!holding && kind==='buy') holding={id:recordId(),member:required(f.member,'成員'),broker:required(f.broker,'券商帳戶'),name:required(f.ticker,'股票名稱')};
        if (!holding) throw Error('請選擇要賣出的持股');
        m.stock=holding.id;m.holding=holding;m.tradeDate=f.tradeDate;
        m.shares=positive(f.shares,'股數')*(kind==='sell'?-1:1);
        m.name=holding.member+' · '+holding.name;
      }
      if (f.source) {
        m.source=f.source;
        m.fundAmount=f.fundAmount?positive(f.fundAmount):m.amount;
        if(m.fundAmount>m.amount) throw Error('使用賣股款不能超過付款金額');
      }
      commitFinance([m],old?[old.id]:[]);
    });
  if(kind==='income') showIncomeSource('kind');
  if (pays) {
    const form=document.querySelector('#finance-dialog form');
    const preview=document.createElement('p');
    preview.setAttribute('aria-live','polite');
    form.querySelector('[role=alert]').before(preview);
    const refresh=()=>{
      const from=form.elements.from.value;
      const amount=Number(form.elements.amount.value);
      const date=form.elements.date.value;
      const order=old?.order??Infinity;
      const earlier=finance.movements.filter(m=>m.id!==old?.id && (m.date<date || m.date===date && (m.order??0)<order));
      const balance=accountBalances(date,earlier)?.[from]??0;
      preview.textContent=from && date && amount>0
        ? accountName(from)+' 帳本餘額 '+money(balance)+' → 扣款 '+money(amount)+' → '+(balance<amount?'不足 '+money(amount-balance):'剩餘 '+money(balance-amount))
        : '';
    };
    form.addEventListener('input',refresh,{signal:previewAbort.signal});
    refresh();
  }
}

function commitFinance(add,remove=[]) {
  const next=checkMovements(add,remove);
  entries=entries.filter(e=>!remove.includes(e.movement));
  for(const c of ccbills) {
    if (!(c.payments||[]).some(p=>remove.includes(p.movement)) && !add.some(m=>m.bill===c.id)) continue;
    c.payments=ccPayments(c).filter(p=>!remove.includes(p.movement));
    c.payments.push(...add.filter(m=>m.bill===c.id).map(m=>({date:m.date,amt:m.amount,movement:m.id,account:m.from})));
    c.paidAmount=totalOf(c.payments,p=>p.amt);c.paidDate=c.payments.at(-1)?.date||'';c.paymentTracked=true;
  }
  finance.movements=next;
  add.forEach(recordActual);
  recalculateTrackedCCCarryovers();
  financeSave();
}

function openBatch(id) {
  const p=finance.plans.find(p=>p.id===id);
  const actual=finance.movements.find(m=>m.plan===id && m.kind==='income');
  if (!actual) {showToast('請先確認實際入帳','w');return;}
  const pending=p.allocations.filter(a=>!a.movement);
  financeForm('已完成分配',pending.map((a,i)=>'<fieldset><label><input type="checkbox" name="c'+i+'">'+safe(a.name)+'</label>'+
    field('a'+i,'實際金額','number',a.amount,'min="0.01" step="0.01"')+field('d'+i,'實際扣款／交割日','date',todayTW())+
    (a.kind==='buy'?select('s'+i,'持股／券商帳戶',stockOptions())+field('q'+i,'成交股數','number','', 'min="1" step="1"')+field('t'+i,'成交日','date',todayTW()):'')+'</fieldset>').join(''),f=>{
    const add=[];
    pending.forEach((a,i)=>{
      if (!f['c'+i]) return;
      const amount=positive(f['a'+i]),date=required(f['d'+i],'日期');
      if (date<actual.date || date>todayTW()) throw Error('分配日期應在實領日至今天之間');
      const m={id:recordId(),kind:a.kind,name:a.name,from:actual.to,date,amount,order:Date.now()+i,allocation:a.id};
      if(a.kind==='transfer') {
        m.to=account(a.to);
        if (m.to===m.from) throw Error('專戶不可與扣款帳戶相同');
      } else {
        const s=stocks.find(s=>String(s.id)===f['s'+i]);
        if (!s) throw Error('請先建立要使用的券商持股');
        m.stock=s.id;m.holding=s;m.shares=positive(f['q'+i],'股數');m.tradeDate=required(f['t'+i],'成交日');
        if (m.tradeDate>m.date || m.tradeDate<actual.date) throw Error('請核對成交日');
      }
      add.push(m);
    });
    if (!add.length) throw Error('請勾選已完成的項目');
    const done=totalOf(finance.movements.filter(m=>p.allocations.some(a=>a.id===m.allocation)),m=>m.amount);
    if (done+totalOf(add,m=>m.amount)>actual.amount) throw Error('分配超出實領金額，請先調整');
    commitFinance(add);
    add.forEach(m=>{p.allocations.find(a=>a.id===m.allocation).movement=m.id;});
    financeSave();
  });
}

function openLoan(id='') {
  const old=finance.loans.find(l=>l.id===id);
  financeForm(old?'核對貸款餘額':'新增貸款',field('name','貸款名稱','text',old?.name,'required')+
    field('date','核對日期','date',todayTW(),'required')+field('balance','銀行顯示的貸款餘額','number','','required min="0" step="0.01"'),f=>{
    if(f.date>todayTW()) throw Error('核對日不可晚於今天');
    const key=id||recordId();
    if(old) old.name=f.name;else finance.loans.push({id:key,name:f.name});
    finance.checks=finance.checks.filter(x=>x.loan!==key || x.date!==f.date);
    finance.checks.push({loan:key,date:f.date,balance:Number(f.balance)});
    financeSave();
  });
}

function loanAt(id,date) {
  return [...finance.checks,...finance.movements.filter(m=>m.checkedBalance!==undefined).map(m=>({...m,balance:m.checkedBalance}))].filter(x=>x.loan===id && x.date<=date).sort(ordering).at(-1);
}

function openValuation() {
  financeForm('記錄持股估值',select('stock','選擇持股',stockOptions())+field('date','估值日期','date',todayTW(),'required')+
    field('price','每股市價','number','','required min="0" step="0.01"'),f=>{
    if(!holdingsAt(f.date)?.some(s=>String(s.id)===f.stock) || f.date>todayTW()) throw Error('請選擇當日的持股');
    finance.prices=finance.prices.filter(p=>p.stock!==f.stock || p.date!==f.date);
    finance.prices.push({stock:f.stock,date:f.date,unitPrice:Number(f.price)});financeSave();
  });
}

function switchFinanceYear(value, month=cM) {
  const year=Number(value);
  if(!Number.isInteger(year) || year<1900 || year>2200) return;
  cY=year;cM=month;rememberView();
  document.getElementById('mlabel').textContent=MN[cM];
  document.getElementById('yr-label').textContent=cY;
  document.getElementById('h-yr').textContent=cY;
  go('finance');
}
function financeYearChooser() {
  const current=Number(todayTW().slice(0,4));
  const years=[...new Set([current-1,current,current+1,cY-1,cY,cY+1,...finance.years,
    ...finance.plans.map(p=>Number(p.month.slice(0,4))),...entries.map(e=>e.year),
    ...ccbills.map(c=>c.year),...finance.rules.map(r=>Number(r.month.slice(0,4)))])].filter(Number.isInteger).sort((a,b)=>a-b);
  return '<label>查看年份 <select onchange="switchFinanceYear(this.value)">'+years.map(year=>'<option'+(year===cY?' selected':'')+'>'+year+'</option>').join('')+'</select></label> ';
}
function startFinanceYear() {
  const year=cY+1;
  if (!finance.years.includes(year)) {
    finance.years.push(year);
    finance.plans.filter(p=>p.month.startsWith(String(cY)) && p.enabled!==false && !p.draft).forEach(p=>{
      const actual=finance.movements.find(m=>m.plan===p.id);
      const month=year+p.month.slice(4);
      if(finance.plans.some(x=>x.month===month && x.kind===p.kind && x.name===p.name)) return;
      finance.plans.push({...p,id:recordId(),month,date:p.date?month+'-'+String(Math.min(+p.date.slice(-2),+endOfMonth(month).slice(-2))).padStart(2,'0'):'',
        amount:p.kind==='income'?(actual?.amount ?? p.amount):p.amount,priorActual:actual?.amount,draft:true,
        allocations:p.allocations.map(a=>({...a,id:recordId(),movement:undefined}))});
    });
    financeSave();
  }
  switchFinanceYear(year,0);
}

function confirmFinanceYear() {
  const draft=finance.plans.filter(p=>p.draft && p.month.startsWith(String(cY)));
  if(!draft.length) return;
  financeForm('確認 '+cY+' 年度計畫',draft.map((p,i)=>'<fieldset><strong>'+safe(p.month+' '+p.name)+'</strong>'+
    select('p'+i,'狀態',[['keep','沿用'],['skip','取消'],['wait','待確認']],'wait')+'</fieldset>').join(''),f=>{
    draft.forEach((p,i)=>{
      if(f['p'+i]==='wait') return;
      p.enabled=f['p'+i]==='keep';p.draft=false;
    });financeSave();
  });
}
function existingActual(p) {
  const moves=finance.movements.filter(m=>m.plan===p.id);
  if (moves.length) return totalOf(moves,m=>m.amount);
  if (!p.periodic || p.kind!=='income') return null;
  const ym=p.date.slice(0,7);
  const old=entries.find(e=>!e.movement && e.type==='income' && e.year===+ym.slice(0,4) && e.month===+ym.slice(5)-1 &&
    (e.name===p.name || (e._auto && financeIncomeSource(e)===(p.incomeSource || financeIncomeSource(p)) && e.acct===accountName(p.account))));
  return old?.amt ?? null;
}
function renderPlanRow(p) {
  const actual=existingActual(p);
  const allocated=totalOf(p.allocations,a=>a.amount);
  const completed=totalOf(finance.movements.filter(m=>p.allocations.some(a=>a.id===m.allocation)),m=>m.amount);
  const info=[...(p.kind==='income'?[p.incomeSource || financeIncomeSource(p)]:[]),'預計 '+(p.date||p.month)+' · '+(p.amount===null?'金額待定':money(p.amount)),
    actual===null?(p.kind==='income'?'待入帳':'待付款'):'實際 '+money(actual)+(p.amount===null?'':' · 差額 '+money(actual-p.amount))];
  if (p.priorActual!==undefined) info.push('去年實領 '+money(p.priorActual));
  if (allocated) info.push('規劃分配 '+money(allocated)+' · 完成 '+money(completed)+(allocated>(actual??p.amount??Infinity)?' · 超出 '+money(allocated-(actual??p.amount)):''));
  const kind=p.kind==='income'?'income':p.kind==='loan'?'loan':'expense';
  const canPost = actual===null || (p.kind!=='income' && actual < p.amount);
  return financeRow(p.name,info.join('｜'),
    (p.periodic?'':financeAction("openPlan('"+p.id+"')",'編輯'))+
    (canPost&&(!p.draft)?financeAction("openMovement('"+kind+"','"+p.id+"')",kind==='income'?'確認入帳':'記付款'):'')+
    (p.kind==='income'&&!p.periodic&&!p.draft?financeAction("openAllocation('"+p.id+"')",'規劃用途'):'')+
    (p.kind==='income'&&actual!==null&&p.allocations.some(a=>!a.movement)?financeAction("openBatch('"+p.id+"')",'已完成分配'):'')+
    (p.allocations.length?'<div>'+p.allocations.map(a=>safe(a.name+' '+money(a.amount)+(a.movement?' 已完成':' 待執行'))).join(' · ')+'</div>':''));
}
function historyMetrics(month) {
  const date=endOfMonth(month);
  if (date>todayTW()) return null;
  const balances=accountBalances(date);
  if(!balances) return null;
  const h=holdingsAt(date);
  const adults=h.filter(s=>!['哲綸','哲聿'].includes(s.member));
  const allChecked=finance.loans.map(l=>loanAt(l.id,date));
  return [totalOf(Object.values(balances),x=>x),totalOf(adults,s=>s.curVal),
    totalOf(h.filter(s=>s.member==='哲綸'),s=>s.curVal),totalOf(h.filter(s=>s.member==='哲聿'),s=>s.curVal),
    allChecked.length&&allChecked.every(Boolean)?totalOf(allChecked,l=>l.balance):null];
}
function renderHistory() {
  const root=document.getElementById('finance-history');
  const months=[...root.querySelectorAll('input')].map(e=>e.value);
  const result=document.getElementById('finance-compare');
  if(months.some(m=>!m)) return;
  const [first,last]=months.map(historyMetrics);
  if(!first||!last){result.textContent='所選月底尚未結束，或缺少可核對的起始資料。';return;}
  const [start,end]=months.map(endOfMonth);
  const dates=finance.movements.filter(m=>m.date>start&&m.date<=end);
  const stockNet=totalOf(dates.filter(m=>m.kind==='buy'||m.kind==='sell'),m=>m.kind==='buy'?m.amount:-m.amount);
  result.innerHTML=['存款與現金','大人持股估值','哲綸持股估值','哲聿持股估值','已核對貸款餘額'].map((label,i)=>
    financeRow(label,first[i]===null||last[i]===null?'缺少核對資料':money(first[i])+' → '+money(last[i])+' · 變動 '+money(last[i]-first[i]))).join('')+
    financeRow('期間現金流','買賣股票淨投入 '+money(stockNet)+' · 已還貸款 '+money(totalOf(dates.filter(m=>m.kind==='loan'),m=>m.amount)));
}
function renderFinance() {
  const root=document.getElementById('finance-content');
  const month=monthKey();
  const monthly=plansFor(month);
  const annual=Array.from({length:12},(_,i)=>cY+'-'+String(i+1).padStart(2,'0')).flatMap(plansFor);
  const draft=finance.plans.filter(p=>p.draft&&p.month.startsWith(String(cY)));
  const movements=finance.movements.filter(m=>m.date.startsWith(month));
  const monthEntries=entries.filter(e=>e.year===cY&&e.month===cM);
  const plannedExpenses=totalOf(annual.filter(p=>p.kind!=='income'),p=>p.amount);
  const plannedIncome=totalOf(annual.filter(p=>p.kind==='income'),p=>p.amount);
  const yearEntries=entries.filter(e=>e.year===cY);
  const yearIncome=totalOf(yearEntries.filter(e=>e.type==='income'),e=>e.amt)+totalOf(bigitems.filter(b=>b.type==='income'&&b.date.startsWith(String(cY))),b=>b.amt);
  const loansPaid=totalOf(finance.movements.filter(m=>m.kind==='loan'&&m.date.startsWith(String(cY))),m=>m.amount);
  const yearExpenses=Array.from({length:12},(_,m)=>Object.values(getCatTotals(cY,m)).reduce((a,b)=>a+b,0)).reduce((a,b)=>a+b,0)+totalOf(bigitems.filter(b=>b.type==='expense'&&b.date.startsWith(String(cY))),b=>b.amt)+loansPaid;
  root.innerHTML='<h2>'+cY+' 年度計畫</h2>'+financeYearChooser()+financeAction('openPlan()','新增年度預計大額收支項目')+financeAction("openRule('' ,null,'income')",'新增固定收入')+
    financeAction("openRule('' ,null,'expense')",'新增固定支出')+
    financeAction('startFinanceYear()','準備下一年')+(draft.length?financeAction('confirmFinanceYear()','確認年度草稿'):'')+
    financeRow('年度預估','收入 '+money(plannedIncome)+' · 支出 '+money(plannedExpenses)+' · 差額 '+money(plannedIncome-plannedExpenses))+
    financeRow('年度實際','收入 '+money(yearIncome)+' · 支出及還款 '+money(yearExpenses)+' · 差額 '+money(yearIncome-yearExpenses))+
    '<details><summary>全年安排</summary>'+Array.from({length:12},(_,i)=>{
      const ym=cY+'-'+String(i+1).padStart(2,'0'), plans=annual.filter(p=>p.month===ym||p.date?.startsWith(ym));
      return '<h3>'+(i+1)+' 月</h3>'+(plans.map(renderPlanRow).join('')||'<p>未設定</p>');
    }).join('')+'</details>'+draft.map(renderPlanRow).join('')+
    '<h2>'+month+' 應收應付</h2>'+monthly.map(renderPlanRow).join('')+
    '<details><summary>固定設定和生效月份</summary>'+autoIncome.filter(a=>!finance.rules.some(r=>r.key==='legacy-'+a.id)).map(a=>financeRow(a.name,'原固定收入設定 · '+money(a.amt),financeAction('openAutoInc('+Number(a.id)+')','設定自動入帳'))).join('')+finance.rules.map(r=>financeRow(r.name,r.month+' 起 · '+money(r.amount),financeAction("openRule('"+r.key+"')",'設定變更'))).join('')+'</details>'+
    '<h2>記一筆</h2>'+Object.entries(kinds).map(([k,label])=>financeAction("openMovement('"+k+"')",label)).join('')+
    (!finance.opening?financeAction('openFinanceSetup()','核對起始餘額'):'')+
    '<h3>本月交易</h3>'+movements.slice().sort(ordering).reverse().map(m=>financeRow(m.name,m.date+' · '+kinds[m.kind]+' '+money(m.amount)+(m.from?' · '+accountName(m.from):'')+(m.to?' → '+accountName(m.to):''),m.allocation?'':
      financeAction("openMovement('"+m.kind+"','','"+m.id+"')",'編輯'))).join('')+
    monthEntries.filter(e=>!e.movement).map(e=>financeRow(e.name||e.cat,'原有紀錄 · '+money(e.amt))).join('')+
    '<h2>資產與負債</h2>'+financeAction('openAcct(null)','新增帳戶／存錢罐')+financeAction('openLoan()','新增貸款')+financeAction('openValuation()','記錄持股估值')+
    accts.map(a=>financeRow(a.name,money(a.bal)+(a.archived?' · 已停用':''),financeAction('openAcct('+Number(a.id)+')','編輯帳戶'))).join('')+
    ['大人','哲綸','哲聿'].map(member=>financeRow(member+'持股',money(totalOf(stocks.filter(s=>member==='大人'?!['哲綸','哲聿'].includes(s.member):s.member===member),s=>s.curVal)))).join('')+
    finance.loans.map(l=>{const check=loanAt(l.id,todayTW());return financeRow(l.name,check?money(check.balance)+' · '+check.date+' 核對':'尚未核對',financeAction("openLoan('"+l.id+"')",'核對餘額'));}).join('')+
    '<h2>月底比較</h2><div id="finance-history"><label>起始月<input aria-label="起始月" type="month" onchange="renderHistory()"></label><label>比較月<input aria-label="比較月" type="month" onchange="renderHistory()"></label></div><div id="finance-compare"></div>';
}
function refreshFinance() {
  try { autoPost(); } catch(err) { showToast(err.message,'w'); }
  renderAll();
}
function showFinanceHome() {
  const month=monthKey();
  document.getElementById('finance-home').innerHTML=plansFor(month).filter(p=>!p.periodic || existingActual(p)===null).map(renderPlanRow).join('');
}
