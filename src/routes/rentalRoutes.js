import { Hono } from 'hono';
import {  createRentalOrder} from '../controllers/rentalController.js';

const rentalRoutes = new Hono();


rentalRoutes.post('/orders', createRentalOrder);



export default rentalRoutes;
