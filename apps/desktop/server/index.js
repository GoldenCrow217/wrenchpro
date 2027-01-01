// Desktop/Electron startup owns the listener; app.js can be imported by QA.
const { app } = require('./app');
const PORT = process.env.PORT || 3000;

app.listen(PORT, '127.0.0.1', () => {
  console.log(`WrenchPro running at http://127.0.0.1:${PORT}`);
});
