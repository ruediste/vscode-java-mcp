package shop;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.util.List;
import org.junit.jupiter.api.Test;

class CheckoutTest {
    private final Checkout checkout = new Checkout(List.of(new Promotion(12, 10), new Promotion(1042, 20)));

    @Test
    void appliesPromotions() {
        List<Item> items = List.of(new Item("Tea", 12, 1000), new Item("Cup", 7, 500), new Item("Coffee", 1042, 2000));
        assertEquals(900 + 500 + 1600, checkout.total(items));
    }

    @Test
    void withoutPromotion() {
        assertEquals(500, checkout.total(List.of(new Item("Cup", 7, 500))));
    }
}
