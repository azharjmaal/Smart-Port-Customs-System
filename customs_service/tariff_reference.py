"""Historical, non-official reference rates for Sudan customs assessment.

Source: U.S. Department of Commerce, Sudan Import Tariffs, FY2022
(last published 2022-07-30). These broad product-group rates are for
simulation/testing only and are not a current official Sudan tariff schedule.
"""

TARIFF_REFERENCE_YEAR = 2022
TARIFF_SOURCE = "U.S. Department of Commerce – Sudan Import Tariffs (FY2022)"

TARIFF_GROUPS = {
    "general_cargo": {"label": "بضائع عامة (اختيار يدوي)", "rate": 5.0},
    "animal_dairy_fruit_vegetables_coffee_tea": {"label": "منتجات حيوانية وألبان وفواكه وخضروات وقهوة وشاي", "rate": 40.0},
    "oilseeds_fats_oils_sugar_confectionery": {"label": "بذور زيتية ودهون وزيوت وسكر وحلويات", "rate": 40.0},
    "beverages_tobacco": {"label": "مشروبات وتبغ", "rate": 100.0},
    "other_agriculture": {"label": "منتجات زراعية أخرى", "rate": 80.0},
    "fish_products": {"label": "أسماك ومنتجاتها", "rate": 45.0},
    "minerals_metals_petroleum_chemicals": {"label": "معادن وبترول ومواد كيميائية", "rate": 100.0},
    "wood_paper_textiles_clothing_leather_footwear": {"label": "أخشاب وورق ومنسوجات وملابس وجلود وأحذية", "rate": 50.0},
    "machinery_transport_manufactures": {"label": "آلات ومعدات كهربائية وغير كهربائية ومعدات نقل ومصنوعات", "rate": 100.0},
}
