"""Generate test/fixture.pdf with known sentences on two pages."""
import os
import fitz  # PyMuPDF

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "fixture.pdf")

doc = fitz.open()
p1 = doc.new_page()
p1.insert_text((72, 100), "Our analysis was set to extract technical types of policy goals in order to develop a classification.")
p1.insert_text((72, 130), "This means that we searched for a pattern of relationships between technical characteristics.")
p1.insert_text((72, 160), "Data description and analysis")
p2 = doc.new_page()
p2.insert_text((72, 100), "The definition of policy goals varies across different policy domains and instruments.")
p2.insert_text((72, 130), "Introduction")
doc.save(OUT)
doc.close()
print("wrote", OUT)
