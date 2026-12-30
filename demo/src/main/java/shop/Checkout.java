package shop;

import java.util.List;

public class Checkout {
    private final List<Promotion> promotions;

    public Checkout(List<Promotion> promotions) {
        this.promotions = promotions;
    }

    public long total(List<Item> items) {
        long total = 0;
        for (Item item : items) {
            long price = item.price();
            for (Promotion promotion : promotions) {
                if (item.category() == promotion.category()) {
                    price -= price * promotion.percent() / 100;
                }
            }
            total += price;
        }
        return total;
    }
}
