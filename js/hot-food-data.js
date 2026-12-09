/* CR Bakery hot food (preorder, pickup only).
   - leadDays: how many days ahead an order must be placed (1 = no same-day orders: order by
     the day before pickup, Pacific time).
   - pickupDays: the days customers can pick up.
   - pickupStart / pickupEnd: first and last pickup time offered (24-hour, every 30 minutes).
   - dayHours: different pickup hours for certain days (overrides pickupStart / pickupEnd).
   - hoursText: how the pickup hours are written on the page.
     Several customers can choose the same time.
   - daysAhead: how far ahead customers can order (31 = about a month).
   Items work like the menu (see menu-data.js). An item with fillings gets one order line
   per filling and size, e.g. "Pork Tamales, Half dozen". */
window.HOT_FOOD = {
  title: "Hot Food",
  leadDays: 1,
  pickupDays: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  pickupStart: "12:00",
  pickupEnd: "19:00",
  dayHours: {
    Saturday: { start: "10:00", end: "17:00" },
    Sunday: { start: "10:00", end: "17:00" }
  },
  hoursText: "Monday to Friday 12:00 PM to 7:00 PM, Saturday and Sunday 10:00 AM to 5:00 PM",
  pickupLocation: "",   // set this (e.g. "near 65th St & Fruitridge Rd") if hot food is ever picked up somewhere other than SITE.pickupArea
  daysAhead: 31,
  boxLimit: 30,          // most boxes per pickup day (each half dozen or dozen = 1 box). The booking
                         // service enforces this too - keep HOT_BOX_LIMIT in worker/index.js the same.
  /* Holidays: pickup days with their own hours and, optionally, their own order deadline
     (orderBy: "YYYY-MM-DD HH:MM", Pacific), e.g.
     { date: "2026-11-26", name: "Thanksgiving", pickupStart: "09:00", pickupEnd: "16:00", orderBy: "2026-11-25 17:00" } */
  holidays: [],
  items: [
    { id: "tamales", name: "Tamales", orderPage: "hot-food.html",
      description: "Choose pork, chicken, or cheese with peppers - or mix and match fillings in one box.",
      mixAndMatch: true,   // adds a "Mix & match a box" builder: customers split a half dozen or dozen across fillings
      images: [
        { src: "images/tamales.jpg",       alt: "Pork, chicken, and cheese with pepper tamales cut open on a white plate" },
        { src: "images/tamale-single.jpg", alt: "A whole tamale with red masa on a white plate" }
      ],
      fillings: [
        { id: "pork",    name: "Pork" },
        { id: "chicken", name: "Chicken" },
        { id: "cheese",  name: "Cheese & Pepper" }
      ],
      sizes: [
        { id: "6",  label: "Half dozen", price: 18 },
        { id: "12", label: "Dozen",      price: 35 }
      ] }
  ]
};
