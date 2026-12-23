import { handleSchedule } from '@vercel/schedules';
import { settings, dbQuery, dispatch } from '../lib/scheduling.js';
// Private Vercel schedule trigger; not a public HTTP route.
export const POST=handleSchedule(async()=>{
  const s=settings();
  if(!s.configured||!s.active||process.env.VERCEL_ENV!=='production')return;
  const result=await dispatch(dbQuery());
  console.log('Scheduled audit dispatch:',result);
});
