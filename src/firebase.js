import {initializeApp} from 'firebase/app';
import {getAuth,connectAuthEmulator} from 'firebase/auth';
import {getFirestore,connectFirestoreEmulator} from 'firebase/firestore';
import {getFunctions,httpsCallable,connectFunctionsEmulator} from 'firebase/functions';
const e=import.meta.env;
export const config={apiKey:e.VITE_FIREBASE_API_KEY,authDomain:e.VITE_FIREBASE_AUTH_DOMAIN,projectId:e.VITE_FIREBASE_PROJECT_ID,storageBucket:e.VITE_FIREBASE_STORAGE_BUCKET,messagingSenderId:e.VITE_FIREBASE_MESSAGING_SENDER_ID,appId:e.VITE_FIREBASE_APP_ID};
export const app=initializeApp(config);export const auth=getAuth(app);export const db=getFirestore(app);export const functions=getFunctions(app,e.VITE_FIREBASE_REGION||'asia-south1');
if(e.VITE_USE_EMULATORS==='true'){connectAuthEmulator(auth,'http://127.0.0.1:9099');connectFirestoreEmulator(db,'127.0.0.1',8080);connectFunctionsEmulator(functions,'127.0.0.1',5001);}
const callable=httpsCallable(functions,'ttepApi',{timeout:120000});
export async function api(action,payload={}){
  try{return (await callable({action,payload})).data;}
  catch(err){
    const code=err?.code||'unknown';
    const reference=err?.details?.reference;
    let message=err?.message||'Request failed.';
    if(code==='functions/internal'&&/^internal$/i.test(message.trim())){
      message='Unable to reach TTEP backend or it returned an unexpected error. Verify that ttepApi is deployed in '+(e.VITE_FIREBASE_REGION||'asia-south1')+' and check Cloud Functions logs.';
    }else if(code==='functions/not-found'&&/^not.found$/i.test(message.trim())){
      message='TTEP backend endpoint not found. Verify the function deployment and region.';
    }
    if(reference)message+=' (Reference: '+reference+')';
    // Log only diagnostic metadata, not request data or authentication tokens.
    console.error('[TTEP API]',{action,code,reference,region:e.VITE_FIREBASE_REGION||'asia-south1'});
    const error=new Error(message);error.code=code;error.details=err?.details;throw error;
  }
}