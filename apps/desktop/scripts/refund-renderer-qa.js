const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const root = path.join(__dirname,'..');
  const server = http.createServer((req,res)=>{
    if(req.url==='/'){res.setHeader('Content-Type','text/html; charset=utf-8');res.end(fs.readFileSync(path.join(root,'public','index.html')));}
    else if(req.url==='/shared/pricing.js'){res.setHeader('Content-Type','application/javascript');res.end(fs.readFileSync(path.join(root,'server','pricing.js')));}
    else {res.writeHead(503,{'Content-Type':'application/json'});res.end('{"error":"QA: API not available"}');}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const win = new BrowserWindow({show:false,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});
  try {
    await win.loadURL('http://127.0.0.1:'+server.address().port+'/');
    await win.webContents.executeJavaScript(`(async()=>{
      const assert=(ok,message)=>{if(!ok)throw new Error(message);};
      const tick=()=>new Promise(resolve=>setTimeout(resolve,20));
      const original={id:41,amount:75,first:'Test',last:'Customer',method:'Card',date:today(),payment_type:'payment'};
      state.payments=[original];
      let calls=[],fail=true,release;
      window.api=async(method,route,body)=>{
        if(route==='/api/dashboard')return {monthNetProfit:0};
        assert(method==='POST'&&route==='/api/payments/41/refund','Incorrect request');
        calls.push(body);
        if(fail)throw new Error('Refund QA example rejection');
        await new Promise(resolve=>{release=resolve;});
        return {...original,id:42,parent_payment_id:41,amount:-body.amount,note:body.note,payment_type:'refund'};
      };
      renderFinance();
      const $=id=>document.getElementById(id);
      const clickRefund=()=>document.querySelector('#ledger-tbody button[onclick^="refundPayment"]').click();
      clickRefund();
      const dialog=$('refund-dialog'),amount=$('refund-amount'),reason=$('refund-reason'),save=$('refund-save');
      assert(dialog.open&&amount.value===''&&calls.length===0,'Refund should open empty without posting');
      assert($('refund-notice').textContent.includes('does not send money'),'Ledger-only disclosure is missing');
      $('refund-cancel').click();assert(!dialog.open&&calls.length===0,'Cancel must not post');
      clickRefund();
      amount.value='0.001';save.click();assert(calls.length===0&&$('refund-error').textContent.includes('two decimal'),'Sub-cent amount should be rejected');
      amount.value='76';save.click();assert(calls.length===0&&$('refund-error').textContent.includes('75.00'),'Over-refund should be rejected');
      amount.value='25';save.click();assert(calls.length===0&&$('refund-error').textContent.includes('reason'),'Missing reason should be rejected');
      reason.value='Customer returned part';save.click();await tick();
      assert(dialog.open&&$('refund-error').textContent.includes('QA example rejection'),'Server failure should stay visible within the dialog');
      fail=false;save.click();save.click();
      assert(calls.length===2&&save.disabled&&$('refund-cancel').disabled,'Double-click should not duplicate a pending refund');
      release();await tick();
      assert(!dialog.open&&calls[1].amount===25&&calls[1].note==='Customer returned part','Valid retry did not submit and close');
      assert($('ledger-tbody').textContent.includes('Customer returned part'),'Refund result was not rendered in ledger');
      clickRefund();assert($('refund-summary').textContent.includes('50.00'),'A subsequent refund should show the remaining amount');
    })()`);
    console.log('Desktop refund renderer QA passed');
  } finally {win.destroy();server.close();}
}).then(()=>app.exit(0)).catch(error=>{console.error(error);app.exit(1);});
