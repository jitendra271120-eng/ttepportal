// Run after `npx cap add android`. Global FLAG_SECURE: disables standard screenshots for the whole app.
import fs from 'node:fs';
const path='android/app/src/main/java/com/techtrooper/ttep/MainActivity.java';
if(!fs.existsSync(path))throw Error('Generate the Android project with npx cap add android first.');
const old=fs.readFileSync(path,'utf8');
if(old.includes('FLAG_SECURE')){console.log('Already protected.');process.exit(0);}
if(old.includes('super.onCreate(savedInstanceState);')){
  fs.writeFileSync(path,old.replace('super.onCreate(savedInstanceState);','super.onCreate(savedInstanceState);\n        getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE);'));
  console.log('FLAG_SECURE added without replacing native push setup.');process.exit(0);
}
if(!/class MainActivity extends BridgeActivity\s*\{\s*\}/.test(old))throw Error('MainActivity has custom code. Add FLAG_SECURE manually without replacing it.');
const patched=old.replace(/class MainActivity extends BridgeActivity\s*\{\s*\}/,`class MainActivity extends BridgeActivity {
    @Override public void onCreate(android.os.Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE);
    }
}`);
fs.writeFileSync(path,patched);console.log('FLAG_SECURE added to MainActivity. Rebuild and test on device.');
