addDish({
  name: "блиинчки",
  emoji: "🥞",
  photo: "photo.jpg",
  photoPosition: "50% 85%",   // какую часть фото показывать (по горизонтали, по вертикали)
  desc: "блииныыы",
  groups: [
    {
      id: "filling",
      title: "может начинку какуета",
      type: "one",
      required: true,
      default: ["не"],
      options: [
        "не",
        "творог",
        "курица и сыр",
        "курица с грибами",
        "Банан",
        "Яблоко с корицей",
      ],
    },
    {
      id: "serve",
      title: "с чем",
      hint: "можно несколько",
      type: "many",
      options: ["сметанка", "сгущёнка", "ягоды", "бананы"],
    },
  ],
});
