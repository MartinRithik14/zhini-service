import { Hono } from 'hono';
import { addcrash,appUpdateskip } from '../controllers/crashController.js';

const crashRoutes = new Hono();

crashRoutes.post('/add', addcrash);
crashRoutes.post('/app-updateskip', appUpdateskip);



export default crashRoutes;
