// Offline browser fixture. No production container, account credentials or database are read.
const {createCipheriv, pbkdf2Sync, randomBytes} = require('node:crypto');

module.exports = function demoSnapshot() {
  const day = '2026-01-03';
  const id = 'demo-campaign';
  const payload = {
    meta: {account:{id:'demo', name:'Демонстрация', currency:'USD', data_through:day},
      date_min:day, date_max:day, fact_currencies:['USD'], counts:{changes:0, fact_campaign_day:1}, targets:0, negatives:0},
    campaigns:[{campaign_id:id, name:'Тестовая кампания', state:'ENABLED', budget:5}],
    adgroups:[], targets:[], changes:[], runs:[],
    coverage:[{dataset:'campaign_day',date:day,rows:1,spend:1,status:'OK'}],
    facts:{campaign_day:[[day,id,50,2,1,0,0,0]], target_day:[], searchterm_day:[], placement_day:[], product_day:[]},
    kdp:{currency:'USD',catalog:[],days:[{date:day,total_units:0,total_revenue:0,total_royalty:0,other_units:0,units_by_asin:{}}]},
  };
  const login = 'demo', passphrase = randomBytes(24).toString('base64url');
  const salt = randomBytes(16), nonce = randomBytes(12), iter = 1000;
  const key = pbkdf2Sync(login + '\0' + passphrase, salt, iter, 32, 'sha256');
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return {passphrase, container:{v:1,kdf:'PBKDF2-SHA256',iter,login,salt:salt.toString('base64'),
    nonce:nonce.toString('base64'),ct:ct.toString('base64')}};
};
