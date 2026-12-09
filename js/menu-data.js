/* CR Bakery menu.
   To add an item, copy a line inside "items" and change it.
   - id:          short unique name, lowercase with dashes
   - price:       number, no $ sign
   - description: optional, shown in the pop-up when a customer clicks the item's photo or name
   - image:       optional, e.g. "images/peach.jpg" (a placeholder shows until you add one)
   - alt:         optional short description of the photo, for screen readers
   - regularPrice: optional, for a sale: the usual price, shown crossed out next to price.
                  promoShort is a small badge on the card (e.g. "$15 off launch"); promo is a line in the pop-up.
   - priceFrom:   optional scheduled price change: priceFrom: { date: "YYYY-MM-DD", price: 50 }
   - availableFrom / availableUntil (on an item): optional first and last day the item is shown
   - paymentLink: optional, reserved for a Stripe Payment Link later
   - images:      optional, for more than one photo: images: [{ src: "images/a.jpg", alt: "..." }, ...]
                  Customers can swipe through them (or use the arrows) on the menu.
   - allergy:     optional allergy warning shown in the pop-up and order form, e.g. "Contains tree nuts (walnuts)."
                  allergyShort is the short label on the menu card, e.g. "Contains nuts".
   - sizes:       optional, for an item sold in more than one size. Leave out price and list
                  each size instead: sizes: [{ id: "x-6", label: "Half dozen", price: 10 }, ...]
                  The menu shows one photo with every size and price; the order form gets a line per size.

   A section with smallerOf: "<section id>" lists that section's cakes in a smaller size (see "six-inch").
   A section can also start on a set day (availableFrom: "YYYY-MM-DD") or be a limited-time special. Add:
   - availableUntil: "YYYY-MM-DD"  (the last day it is offered; the whole
                     section disappears from the site by itself the day after)
   - note:          optional line shown under the section heading
   To end a special early, change the date or delete the whole section block. */
window.MENU = {
  sections: [
    {
      id: "seasonal",
      title: "Christmas Menu",
      description: "Holiday treats, here through Christmas.",
      availableUntil: "2026-12-25",
      note: "Available through December 25.",
      layout: "cards",
      items: [
        { id: "pomegranate-cheesecake", name: "Pomegranate Cheesecake", price: 50, regularPrice: 65,
          promoShort: "$15 off launch", promo: "Christmas launch special: $15 off. Regularly $65.",
          description: "Our newest cheesecake, made completely from scratch. A rich, velvety cheesecake blended with our homemade pomegranate pur\u00e9e for real pomegranate flavor in every bite, baked in our signature homemade graham cracker crust, then finished with a glossy layer of more pomegranate pur\u00e9e and a generous crown of jewel-bright pomegranate seeds. Sweet, tangy, and bursting with festive color.",
          image: "images/pomegranate-cheesecake.jpg", alt: "Cheesecake topped with pomegranate pur\u00e9e and pomegranate seeds, next to an opened pomegranate", paymentLink: "" }
      ]
    },
    {
      id: "fall-2026",
      title: "Seasonal Menu",
      description: "Here for a limited time only.",
      availableUntil: "2026-11-30",
      note: "Available through November 30.",
      layout: "cards",
      items: [
        { id: "pumpkin-cheesecake", name: "Pumpkin Cheesecake", price: 60, description: "Creamy cheesecake made with homemade pumpkin pur\u00e9e, baked in a buttery graham cracker crust, and topped with real pumpkin pieces slow-cooked with cinnamon sticks and brown sugar. Warm, spiced, and full of fall flavor.", image: "images/pumpkin-cheesecake.jpg", alt: "Pumpkin cheesecake topped with a fan of glazed pumpkin", paymentLink: "" },
        { id: "pumpkin-cookies", name: "Pumpkin Cookies", paymentLink: "",
          description: "All the cozy flavor of our Pumpkin Bread, in cookie form. Made with our homemade pumpkin pur\u00e9e and warm fall spices, these soft, cake-like cookies are tender, perfectly sweet, and full of rich pumpkin flavor.",
          images: [
            { src: "images/pumpkin-cookies.jpg",        alt: "Soft pumpkin cookies on a wooden board" },
            { src: "images/pumpkin-cookies-inside.jpg", alt: "A pumpkin cookie broken in half to show the soft, cakey inside" }
          ],
          sizes: [
            { id: "pumpkin-cookies-6",  label: "Half dozen", price: 12 },
            { id: "pumpkin-cookies-12", label: "Dozen",      price: 18 },
            { id: "pumpkin-cookies-24", label: "2 dozen",    price: 32 }
          ] },
        { id: "pumpkin-bread", name: "Pumpkin Bread", price: 18, description: "Made with our homemade pumpkin pur\u00e9e and warm fall spices, then baked to a beautiful golden-brown finish. This moist, tender loaf has a soft crumb, rich pumpkin flavor, and just the right amount of sweetness. Fall in every slice.",
          images: [
            { src: "images/pumpkin-bread.jpg",        alt: "A whole loaf of pumpkin bread on a wooden board" },
            { src: "images/pumpkin-bread-sliced.jpg", alt: "Pumpkin bread cut open to show the soft inside" }
          ], paymentLink: "" }
      ]
    },
    {
      id: "signature",
      title: "The signature rounds",
      description: "Handcrafted 9-inch artisanal rounds, sold as whole cakes.",
      layout: "cards",
      items: [
        { id: "pomegranate-cheesecake", name: "Pomegranate Cheesecake", price: 50, regularPrice: 65, saleUntil: "2026-12-31",
          promoShort: "$15 off launch", promo: "Launch special: $15 off through December 31. Regularly $65.",
          priceFrom: { date: "2027-01-01", price: 65 }, availableFrom: "2026-12-26",
          description: "Here for a limited time only.",
          image: "images/pomegranate-cheesecake.jpg", alt: "Cheesecake topped with pomegranate pur\u00e9e and pomegranate seeds, next to an opened pomegranate", paymentLink: "" },
        { id: "blueberry-crumble", name: "Blueberry Crumble", price: 55, regularPrice: 60, saleUntil: "2026-12-31", promoShort: "$5 off", promo: "Holiday special: $5 off through December 31.", priceFrom: { date: "2027-01-01", price: 60 }, description: "A creamy cheesecake with real blueberries throughout, baked in a homemade buttery graham cracker crust. Topped with homemade blueberry glaze, fresh fruit, and a homemade crumble, then finished with a drizzle of lemon white chocolate ganache. Bright, rich, and bursting with blueberry flavor.", image: "images/blueberry-crumble.jpg", alt: "Blueberry cheesecake with crumb topping and a white drizzle", paymentLink: "" },
        { id: "apple-crumble",     name: "Apple Crumble",     price: 55, regularPrice: 60, saleUntil: "2026-12-31", promoShort: "$5 off", promo: "Holiday special: $5 off through December 31.", priceFrom: { date: "2027-01-01", price: 60 }, description: "A creamy cheesecake swirled with homemade caramel apples, baked in our signature homemade graham cracker crust. Topped with more caramel apples and a homemade crumble. Warm, buttery, and full of caramel apple flavor.", image: "images/apple-crumble-v2.jpg", alt: "Cheesecake with a golden crumb topping", paymentLink: "" },
        { id: "fresh-strawberry",  name: "Fresh Strawberry",  price: 50, priceFrom: { date: "2027-01-01", price: 60 }, description: "A creamy cheesecake filled with bites of real strawberries, baked in our signature homemade graham cracker crust. Topped with fresh strawberries and a glossy strawberry glaze we make from real fruit. Sweet, fresh, and bursting with strawberry flavor.", image: "images/fresh-strawberry.jpg", alt: "Cheesecake topped with fresh strawberries and glaze", paymentLink: "" },
        { id: "berry-bliss",       name: "Berry Bliss",       price: 45, priceFrom: { date: "2027-01-01", price: 55 }, description: "Creamy blueberry cheesecake baked in a buttery graham cracker crust, finished with a glossy strawberry glaze, fresh strawberries, and plump blueberries. Rich, smooth, and bursting with berry flavor.", image: "images/berry-bliss.jpg", alt: "Cheesecake topped with glazed strawberries and fresh blueberries", paymentLink: "" },
        { id: "triple-berry",      name: "Triple Berry",      price: 40, priceFrom: { date: "2027-01-01", price: 55 }, description: "A creamy cheesecake packed with real blueberries, raspberries, and blackberries throughout, baked in our signature homemade graham cracker crust. Topped with a homemade triple berry sauce and fresh berries. Juicy, vibrant, and three times the berry flavor.", image: "images/triple-berry.jpg", alt: "Cheesecake topped with raspberries, blackberries, and blueberries", paymentLink: "" },
        { id: "raspberry",         name: "Raspberry",         price: 40, priceFrom: { date: "2027-01-01", price: 50 }, description: "A creamy cheesecake with real raspberries throughout, baked in our signature homemade graham cracker crust. Topped with a homemade raspberry sauce and fresh raspberries. Sweet, tart, and full of bright raspberry flavor.", image: "images/raspberry.jpg", alt: "Cheesecake topped with fresh raspberries", paymentLink: "" },
        { id: "peach",             name: "Peach",             price: 40, priceFrom: { date: "2027-01-01", price: 50 }, description: "A creamy cheesecake swirled with homemade peach sauce, tender peaches, and buttery crumble throughout, baked in our signature homemade graham cracker crust. Topped with more of our peach sauce, a golden homemade crumble, and real peach slices. Like peach cobbler and cheesecake in every bite.", image: "images/peach.jpg", alt: "Cheesecake topped with peach slices", paymentLink: "" },
        { id: "classic-blueberry", name: "Classic Blueberry", price: 40, priceFrom: { date: "2027-01-01", price: 50 }, description: "A creamy cheesecake with real blueberries throughout, baked in our signature homemade graham cracker crust. Topped with fresh blueberries and a glossy blueberry glaze. A timeless favorite, simple and full of blueberry flavor.", image: "images/classic-blueberry.jpg", alt: "Cheesecake topped with glossy blueberries", paymentLink: "" },
        { id: "zesty-lemon",       name: "Zesty Lemon",       price: 40, priceFrom: { date: "2027-01-01", price: 45 }, description: "A creamy cheesecake infused with bright, natural lemon flavor, baked in our signature homemade graham cracker crust. Topped with a silky homemade lemon curd, swirls of whipped cream, and fresh lemon wedges. Tangy, refreshing, and just the right amount of sweet.", image: "images/zesty-lemon.jpg", alt: "Lemon cheesecake with whipped cream and lemon slices", paymentLink: "" },
        { id: "classic-cheesecake", name: "Classic Cheesecake", price: 35, priceFrom: { date: "2027-01-01", price: 40 }, description: "Simple, timeless, and made completely from scratch. Our signature creamy cheesecake is flavored with our own homemade vanilla extract and baked in our homemade graham cracker crust until golden on top. Smooth, rich, and perfectly balanced: pure, classic cheesecake the way it should be. Perfect on its own or with your favorite topping.", image: "images/classic-cheesecake.jpg", alt: "A golden plain cheesecake with a graham cracker crust on a wooden board", paymentLink: "" }
      ]
    },
    {
      id: "six-inch",
      title: "6-Inch Rounds",
      description: "All of our signature cheesecakes in a smaller size, perfect for 4 to 6 people.",
      availableFrom: "2026-12-26",
      layout: "rows",
      noThumbs: true,              // a simple price list; the pop-up still shows the cake's photo
      smallerOf: "signature",      // same cakes and descriptions as the signature rounds
      sizeLabel: "6-inch",
      bundleDeal: {                // "Sweet Start Special": $10 off when the order has two 6-inch cakes (once per order)
        from: "2026-12-26", until: "2027-01-15", count: 2, off: 10, maxPerOrder: 1,
        short: "Sweet Start Special",
        text: "Sweet Start Special: Welcome the new year with a sweet delight! Get $10 off any two 6-inch cheesecakes. That's two flavors for about the price of one 9-inch. December 26 \u2013 January 15, once per order.",
        label: "Sweet Start Special: $10 off two 6-inch cheesecakes"
      },
      prices: {
        "pomegranate-cheesecake": 40,
        "blueberry-crumble": 35, "apple-crumble": 35, "fresh-strawberry": 35,
        "berry-bliss": 32, "triple-berry": 32,
        "raspberry": 30, "peach": 30, "classic-blueberry": 30,
        "zesty-lemon": 28,
        "classic-cheesecake": 25
      },
      items: []
    },
    {
      id: "toppings",
      title: "Toppings on the Side",
      description: "Add a homemade real-fruit topping to any cheesecake. Each comes in an 8 oz cup, enough for a whole 9-inch cake. Keep refrigerated.",
      availableFrom: "2027-01-01",
      layout: "rows",
      items: [
        { id: "topping-lemon-curd", name: "Lemon Curd", price: 7, description: "Silky homemade lemon curd, bright and tangy. Contains eggs and butter." },
        { id: "topping-peach", name: "Peach Pur\u00e9e", price: 7, description: "Homemade purée made with real peaches." },
        { id: "topping-strawberry", name: "Strawberry Pur\u00e9e", price: 8, description: "Homemade purée made with real strawberries." },
        { id: "topping-blueberry", name: "Blueberry Pur\u00e9e", price: 8, description: "Homemade purée made with real blueberries." },
        { id: "topping-triple-berry", name: "Triple Berry Pur\u00e9e", price: 10, description: "Homemade purée made with real blueberries, raspberries, and blackberries." },
        { id: "topping-raspberry", name: "Raspberry Pur\u00e9e", price: 10, description: "Homemade purée made with real raspberries." },
        { id: "topping-pomegranate", name: "Pomegranate Pur\u00e9e", price: 10, description: "Our signature homemade purée made with real pomegranates." }
      ]
    },
    {
      id: "half-and-half",
      title: "Best of Both: Half & Half",
      description: "Can't decide? Get the best of both worlds in one round.",
      availableUntil: "2026-12-25",   // Half & Half cakes are retired Dec 26; the 6-inch rounds take their place
      layout: "rows",
      items: [
        { id: "blueberry-apple-crumble",          name: "Blueberry & Apple Crumble",          price: 60, description: "Two of our crumbles in one round: half Blueberry Crumble, with real blueberries, homemade blueberry glaze and a lemon white chocolate ganache drizzle, and half Apple Crumble, with homemade caramel apples. Both topped with our homemade crumble on our signature graham cracker crust.", image: "images/blueberry-apple-crumble.jpg", alt: "Half blueberry, half apple crumble cheesecake", paymentLink: "" },
        { id: "lemon-blueberry-crumble",          name: "Lemon & Blueberry Crumble",          price: 50, description: "Half Zesty Lemon, with silky homemade lemon curd, whipped cream and lemon wedges, and half Blueberry Crumble, with real blueberries, homemade crumble and lemon white chocolate ganache. Bright and tangy meets rich and fruity.", image: "images/lemon-blueberry-crumble.jpg", alt: "Half lemon, half blueberry crumble cheesecake", paymentLink: "" },
        { id: "lemon-apple-crumble",              name: "Lemon & Apple Crumble",              price: 50, description: "Half Zesty Lemon, with silky homemade lemon curd, whipped cream and lemon wedges, and half Apple Crumble, with homemade caramel apples and buttery crumble. Fresh citrus on one side, warm caramel apple on the other.", image: "images/lemon-apple-crumble.jpg", alt: "Half lemon, half apple crumble cheesecake", paymentLink: "" },
        { id: "classic-blueberry-strawberry",     name: "Classic Blueberry & Strawberry",     price: 45, description: "Half Classic Blueberry, with real blueberries and a glossy blueberry glaze, and half Fresh Strawberry, with real strawberry bites and a strawberry glaze made from real fruit. Two fruit favorites in one round.", image: "images/classic-blueberry-strawberry.jpg", alt: "Half blueberry, half strawberry cheesecake", paymentLink: "" },
        { id: "strawberry-triple-berry",          name: "Strawberry & Triple Berry",          price: 45, description: "Half Fresh Strawberry, with real strawberry bites and a strawberry glaze made from real fruit, and half Triple Berry, packed with blueberries, raspberries and blackberries under a homemade triple berry sauce. A berry lover's dream.", image: "images/strawberry-triple-berry.jpg", alt: "Half strawberry, half triple berry cheesecake", paymentLink: "" },
        { id: "classic-blueberry-triple-berry",   name: "Classic Blueberry & Triple Berry",   price: 40, description: "Half Classic Blueberry, with real blueberries and a glossy blueberry glaze, and half Triple Berry, packed with blueberries, raspberries and blackberries under a homemade triple berry sauce. All berries, all the way through.", image: "images/classic-blueberry-triple-berry.jpg", alt: "Half blueberry, half triple berry cheesecake", paymentLink: "" },
        { id: "classic-blueberry-lemon",          name: "Classic Blueberry & Lemon",          price: 40, description: "Half Classic Blueberry, with real blueberries and a glossy blueberry glaze, and half Zesty Lemon, with silky homemade lemon curd, whipped cream and lemon wedges. Sweet blueberry and bright lemon, a classic pair.", image: "images/classic-blueberry-lemon.jpg", alt: "Half blueberry, half lemon cheesecake", paymentLink: "" }
      ]
    },
    {
      id: "cookies",
      title: "Cookies",
      description: "Baked fresh, by the half dozen, dozen, or 2 dozen.",
      layout: "cards",
      items: [   // add a photo by setting image: "images/your-photo.jpg" (or images: [...] for several)
        { id: "classic-chocolate-chip", name: "Classic Chocolate Chip Cookies", description: "Our classic chocolate chip cookies are rich and buttery, loaded with chocolate chips in every bite. Golden and crisp on the edges with a soft, chewy center, they hit that perfect balance of crunch and softness. A timeless favorite, baked just right.", image: "images/classic-chocolate-chip.jpg", alt: "Three golden chocolate chip cookies on a white plate", paymentLink: "",
          sizes: [
            { id: "classic-chocolate-chip-6",  label: "Half dozen", price: 10 },
            { id: "classic-chocolate-chip-12", label: "Dozen",      price: 15 },
            { id: "classic-chocolate-chip-24", label: "2 dozen",    price: 28 }
          ] },
        { id: "banana-chocolate-chip", name: "Banana Chocolate Chip Cookies", description: "Everything you love about our banana bread, in cookie form. These soft, fluffy cookies are moist and full of real banana flavor, with chocolate chips throughout. Like a warm slice of banana bread you can hold in one hand.", image: "", alt: "", paymentLink: "",
          sizes: [
            { id: "banana-chocolate-chip-6",  label: "Half dozen", price: 12 },
            { id: "banana-chocolate-chip-12", label: "Dozen",      price: 18 },
            { id: "banana-chocolate-chip-24", label: "2 dozen",    price: 32 }
          ] },
        { id: "mm-cookies", name: "M&M Cookies", description: "Our classic M&M cookies are golden and crisp on the edges with a soft center, packed with colorful M&M's in every bite. Every cookie gets a pop of color and a little chocolatey crunch. A fun, nostalgic treat that's always a crowd-pleaser, especially with kids.", image: "images/mm-cookies.jpg", alt: "Golden M&M cookies studded with colorful candies on a white plate", paymentLink: "",
          sizes: [
            { id: "mm-cookies-6",  label: "Half dozen", price: 12 },
            { id: "mm-cookies-12", label: "Dozen",      price: 18 },
            { id: "mm-cookies-24", label: "2 dozen",    price: 32 }
          ] },
        { id: "mexican-wedding", name: "Mexican Wedding Cookies", description: "A buttery, crumbly cookie made with toasted pecans that melts in your mouth with every bite. Each one is rolled in a thick, snowy coat of powdered sugar. Delicate, nutty, and a timeless holiday favorite.", image: "images/mexican-wedding.jpg", alt: "Mexican wedding cookies coated in powdered sugar on a green tray", paymentLink: "",
          allergyShort: "Contains nuts", allergy: "Contains tree nuts (pecans). Not suitable for anyone with a nut allergy.",
          sizes: [
            { id: "mexican-wedding-6",  label: "Half dozen", price: 10 },
            { id: "mexican-wedding-12", label: "Dozen",      price: 15 },
            { id: "mexican-wedding-24", label: "2 dozen",    price: 28 }
          ] }
      ]
    },
    {
      id: "breads",
      title: "Breads",
      description: "Sweet breads, baked by the loaf.",
      layout: "cards",
      items: [
        { id: "banana-nut-loaf", name: "Banana Nut Loaf", price: 20, description: "Our moist banana bread, loaded with chopped walnuts and crowned with a thick layer of walnuts that toast golden and crunchy in the oven. A soft, tender crumb with a nutty bite in every slice.",
          allergyShort: "Contains nuts", allergy: "Contains tree nuts (walnuts). Not suitable for anyone with a nut allergy.",
          paymentLink: "",
          images: [
            { src: "images/banana-nut-loaf.jpg",        alt: "A banana nut loaf topped with walnuts on a wooden board" },
            { src: "images/banana-nut-loaf-sliced.jpg", alt: "Banana nut loaf sliced to show walnuts throughout" }
          ] },
        { id: "banana-bread", name: "Banana Bread", price: 16, description: "A classic, moist banana bread baked to a deep golden-brown crust. Every slice has a soft, tender crumb flecked with real banana and just the right amount of sweetness. Simple, comforting, and perfect with your morning coffee.", paymentLink: "",
          images: [
            { src: "images/banana-bread.jpg",        alt: "A golden loaf of banana bread on a wooden board" },
            { src: "images/banana-bread-sliced.jpg", alt: "Banana bread sliced to show the soft inside" }
          ] },
        { id: "bread-bundle", name: "Bread Bundle", price: 32, description: "One Banana Nut Loaf and one Banana Bread - both loaves together for $32 (save $4).",
          allergyShort: "Contains nuts", allergy: "Contains tree nuts (walnuts) - the Banana Nut Loaf in this bundle is made with walnuts. Not suitable for anyone with a nut allergy.", paymentLink: "",
          images: [
            { src: "images/bread-bundle.jpg",        alt: "A banana nut loaf and a banana bread side by side on a wooden board" },
            { src: "images/bread-bundle-sliced.jpg", alt: "Both loaves sliced: banana nut on the left, banana bread on the right" }
          ] }
      ]
    }
  ]
};
