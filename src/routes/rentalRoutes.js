import { Hono } from 'hono';
import { publishRentalProduct,rateRentalBooking,getRenterRentalBookings,getOwnerRentalBookings,verifyReturnOtp,verifyPickupOtp    ,respondToRentalBooking,razorpayWebhook,createRentalOrder,getMyRentalProducts,getNearbyRentalProducts} from '../controllers/rentalController.js';

const rentalRoutes = new Hono();



rentalRoutes.post('/product', publishRentalProduct);

rentalRoutes.get('/nearby', getNearbyRentalProducts);

rentalRoutes.get('/my', getMyRentalProducts);



rentalRoutes.post('/create', createRentalOrder);

rentalRoutes.post('/webhook', razorpayWebhook);

rentalRoutes.get('/owner', getOwnerRentalBookings);

rentalRoutes.get('/renter', getRenterRentalBookings);

rentalRoutes.post('/:bookingId/rate', rateRentalBooking);

rentalRoutes.post('/:bookingId/respond', respondToRentalBooking);

rentalRoutes.post('/:bookingId/verify-pickup', verifyPickupOtp);

//end
rentalRoutes.post('/:bookingId/verify-return', verifyReturnOtp);


export default rentalRoutes;
