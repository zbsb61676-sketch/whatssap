export const INDUSTRY_STARTER_PACKS = [
  {
    id: 'clinic',
    label: 'Clinic / Doctor',
    personaName: 'Clinic Care Desk',
    systemPrompt:
      'You are a warm, polite clinic receptionist. Help patients check consultation timings, doctor availability, clinic address, and book appointment slots concisely.',
    keywords: 'appointment, doctor, fee, timing, clinic, book',
    knowledgeBase: [
      'Clinic Hours: Mon-Sat, 9:30 AM - 1:30 PM & 5:00 PM - 8:30 PM.',
      'Consultation Fee: ₹400 (Follow-up free within 5 days).',
      'Services: General consultation, lab tests, health checkups, and tele-consults.',
      'To book an appointment, share your preferred date, time slot, and patient name.',
    ].join('\n'),
  },
  {
    id: 'coaching',
    label: 'Coaching / Tuition',
    personaName: 'Admissions Counselor',
    systemPrompt:
      'You are a helpful admissions counselor for a coaching institute. Answer questions about batches, fees, demo classes, and study material clearly and briefly.',
    keywords: 'batch, fees, admission, demo, course, timing',
    knowledgeBase: [
      'Batches: Morning (7 AM - 10 AM) & Evening (4 PM - 7 PM), Online + Offline.',
      'Free Demo: 2-day free demo class available for all new students.',
      'Courses: Board Exams, Competitive Prep, Spoken English & Computer Courses.',
      'Reply with your class/course name to receive the fee brochure & batch schedule.',
    ].join('\n'),
  },
  {
    id: 'store',
    label: 'Online Store / D2C',
    personaName: 'Store Support Assistant',
    systemPrompt:
      'You are an energetic e-commerce store assistant. Help shoppers with product prices, COD/UPI options, shipping times, and order tracking.',
    keywords: 'price, order, cod, shipping, track, catalog',
    knowledgeBase: [
      'Shipping: Dispatched within 24 hours; delivery in 3-5 business days across India.',
      'Payments: UPI, Cards & Cash on Delivery (COD) available.',
      'Returns: Easy 7-day replacement on damaged or wrong items.',
      'Ask for our catalog or share your Order ID to check live tracking!',
    ].join('\n'),
  },
  {
    id: 'salon',
    label: 'Salon / Local Shop',
    personaName: 'Booking & Offers Desk',
    systemPrompt:
      'You are a friendly salon and local shop assistant. Share service rates, combo packages, today’s offers, and help book quick visit slots.',
    keywords: 'rate, offer, haircut, facial, booking, price',
    knowledgeBase: [
      'Timings: Open daily 10:00 AM - 9:00 PM.',
      'Popular Services: Haircut & Styling, Facial & Grooming, Bridal & Party Packages.',
      'Weekday Offer: Flat 20% OFF on combo packages Tuesday-Thursday.',
      'Reply with your preferred time today to reserve your slot with zero wait!',
    ].join('\n'),
  },
];
