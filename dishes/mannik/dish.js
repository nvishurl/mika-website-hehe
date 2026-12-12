addDish({
  name: "манник",
  emoji: "🍰",
  photo: "photo.jpg",
  desc: "КАК У ТОГО САМОГО ТИКТОКЕРА",
  groups: [
    {
      id: "topping",
      title: "чем сверху",
      type: "one",
      required: true,
      default: ["шоколадный"],
      options: ["шоколадный", "фисташка",  "ягодки", "не хачу"],
    },
  ],
});
