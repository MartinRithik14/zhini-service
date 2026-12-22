import { Hono } from 'hono';
import { publishRentalProduct,getMyRentalProducts,getNearbyRentalProducts} from '../controllers/rentalController.js';

const rentalRoutes = new Hono();



rentalRoutes.post('/product', publishRentalProduct);
rentalRoutes.get('/nearby', getNearbyRentalProducts);
rentalRoutes.get('/my', getMyRentalProducts);

export default rentalRoutes;
