import { Hono } from 'hono';
import { publishRentalProduct,getNearbyRentalProducts} from '../controllers/rentalController.js';

const rentalRoutes = new Hono();



rentalRoutes.post('/product', publishRentalProduct);
rentalRoutes.get('/nearby', getNearbyRentalProducts);


export default rentalRoutes;
