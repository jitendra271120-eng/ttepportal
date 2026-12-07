import {Capacitor,registerPlugin} from '@capacitor/core';
import {PushNotifications} from '@capacitor/push-notifications';
import {getMessaging,getToken,isSupported,deleteToken} from 'firebase/messaging';
import {app,api,auth} from './firebase';

const NativeSetup=registerPlugin('TtepPushSetup');
export const isAndroid=()=>Capacitor.getPlatform()==='android';
let registering=null;
let generation=0;
let refreshHandle=null;
let registeredUid=null;

async function androidReady(){
  if(!Capacitor.isPluginAvailable('TtepPushSetup')) throw Error('Install the updated TTEP Android app to enable device notifications.');
  if(!(await NativeSetup.readiness()).configured) throw Error('Android Firebase configuration is missing. Rebuild TTEP with google-services.json.');
}
async function saveNativeToken(token,uid,version){
  if(!uid||generation!==version||auth.currentUser?.uid!==uid)throw Error('Account changed during notification registration.');
  const old=localStorage.getItem('ttep_push_token');
  await api('token',{token,platform:'android'});
  if(auth.currentUser?.uid!==uid)throw Error('Account changed during notification registration.');
  localStorage.setItem('ttep_push_token',token);
  if(old&&old!==token)try{await api('token',{token:old,remove:true});}catch(e){console.warn('Previous push token cleanup failed',e.code);}
}
async function registerAndroid(prompt){
  const uid=auth.currentUser?.uid,version=generation;
  if(!uid)throw Error('Sign in first.');
  await androidReady();
  let p=await PushNotifications.checkPermissions();
  const askedKey='ttep_android_permission_asked';
  if(p.receive==='prompt'||p.receive==='prompt-with-rationale'){
    if(!prompt&&localStorage.getItem(askedKey))return false;
    localStorage.setItem(askedKey,'1');
    p=await PushNotifications.requestPermissions();
  }
  if(p.receive!=='granted'){
    if(prompt)throw Error('Notification permission denied. Allow TTEP notifications in Android Settings > Apps > TTEP > Notifications.');
    return false;
  }
  if(generation!==version||auth.currentUser?.uid!==uid)return false;
  await new Promise((resolve,reject)=>{
    let a,b,settled=false;
    const finish=(error)=>{if(settled)return;settled=true;clearTimeout(timer);a?.remove();b?.remove();error?reject(error):resolve();};
    const timer=setTimeout(()=>finish(Error('Push registration timed out. Check your Firebase configuration and internet connection.')),25000);
    (async()=>{
      try{
        a=await PushNotifications.addListener('registration',async t=>{if(settled)return;try{await saveNativeToken(t.value,uid,version);finish();}catch(e){finish(e);}});
        if(settled){await a.remove();return;}
        b=await PushNotifications.addListener('registrationError',e=>finish(Error(e.error||'Native push registration failed.')));
        if(settled){await b.remove();return;}
        await PushNotifications.register();
      }catch(e){finish(e);}
    })();
  });
  // Keep a listener for token changes while this account's app is running.
  if(generation===version&&auth.currentUser?.uid===uid){
    await refreshHandle?.remove();
    refreshHandle=await PushNotifications.addListener('registration',t=>saveNativeToken(t.value,uid,version).catch(e=>console.warn('Push token refresh failed',e.code)));
    registeredUid=uid;
  }
  return true;
}
function nativeRegistration(prompt){
  if(registering)return registering;
  registering=registerAndroid(prompt).finally(()=>{registering=null;});
  return registering;
}
// Called after an active user signs in. An older, unconfigured APK is safely skipped.
export async function autoEnablePush(){
  if(!isAndroid()||!Capacitor.isPluginAvailable('TtepPushSetup'))return false;
  if(registeredUid===auth.currentUser?.uid)return true;
  return nativeRegistration(false);
}
export async function enablePush(){
  if(isAndroid()){
    if(!await nativeRegistration(true))throw Error('Device notifications are not enabled. Check Android notification permissions.');
    return;
  }
  if(Capacitor.isNativePlatform())throw Error('Native iOS notifications require separate APNs configuration.');
  if(!await isSupported())throw Error('Browser push is not supported on this device. In-app notifications still work.');
  const vapidKey=import.meta.env.VITE_FIREBASE_VAPID_KEY;
  if(!vapidKey)throw Error('Set VITE_FIREBASE_VAPID_KEY first.');
  if(await Notification.requestPermission()!=='granted')throw Error('Notification permission denied.');
  
const serviceWorkerRegistration =
    await navigator.serviceWorker.register(
        '/firebase-messaging-sw.js',
        { scope: '/' }
    );

// Wait until the Service Worker is activated.
for (let i = 0; i < 100; i++) {
    if (serviceWorkerRegistration.active?.state === 'activated') {
        break;
    }

    await new Promise(resolve => setTimeout(resolve, 200));
}

if (serviceWorkerRegistration.active?.state !== 'activated') {
    throw new Error(
        'Service Worker activation failed. Refresh the page and try again.'
    );
}

// Generate Firebase notification token.
const t = await getToken(getMessaging(app), {
    vapidKey,
    serviceWorkerRegistration
});

  await api('token',{token:t,platform:'web'});
  localStorage.setItem('ttep_push_token',t);
}
export async function disablePush(){
  generation++;
  registeredUid=null;
  try{await registering;}catch{}
  await refreshHandle?.remove();refreshHandle=null;
  const t=localStorage.getItem('ttep_push_token');
  try{if(t)await api('token',{token:t,remove:true});}
  finally{
    localStorage.removeItem('ttep_push_token');
    try{
      if(isAndroid()&&Capacitor.isPluginAvailable('TtepPushSetup')){
        await androidReady();
        await PushNotifications.unregister();
        await PushNotifications.removeAllDeliveredNotifications();
      }else if(!Capacitor.isNativePlatform()&&t&&await isSupported())await deleteToken(getMessaging(app));
    }catch(e){console.warn('Local push cleanup failed',e.code);}
  }
}
