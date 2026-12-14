import { Hono } from 'hono';
import { getNearbyService,rejectServiceTicket,updateServiceProvider,getHomeServiceHistory,submitTicketRating,createServiceProvider,addTicketBilling,createServiceTicket,getProviderTickets,updateTicketStatus,getServiceProviderByMobile } from '../controllers/serviceController.js';

const serviceRouter = new Hono();


serviceRouter.post('/service', getNearbyService);




serviceRouter.post('/create-provider', createServiceProvider);
serviceRouter.put("/update-provider", updateServiceProvider);

serviceRouter.get('/provider', getServiceProviderByMobile);

serviceRouter.post('/create-ticket', createServiceTicket);
serviceRouter.post('/reject-ticket', rejectServiceTicket);
serviceRouter.post('/provider-tickets', getProviderTickets);


serviceRouter.put('/update-status', updateTicketStatus);


serviceRouter.post("/billing/:id", addTicketBilling);

serviceRouter.get('/billing/:phone', getHomeServiceHistory);

serviceRouter.post('/submit-rating', submitTicketRating);

export default serviceRouter;